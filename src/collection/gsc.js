import { getDataSource } from '../data-sources.js';
import { refreshGoogleAccessToken } from '../google.js';
import { googleFetch } from '../rate-limit.js';
import { executeSourceCollector } from './source-runner.js';

const SITE_API='https://www.googleapis.com/webmasters/v3/sites/';
const INSPECTION_API='https://searchconsole.googleapis.com/v1/urlInspection/index:inspect';
const DAY=/^\d{4}-\d{2}-\d{2}$/;
const DOMAIN=/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const GSC_DIMENSIONS=Object.freeze(['query','page','country','device']);
const PAGE_LIMIT=1000;
const MAX_REPORT_ROWS=4000;

function webUrl(value) {
  if(typeof value!=='string'||!value||value.length>2048)throw new TypeError('Invalid HTTP(S) URL.');
  let url;
  try { url=new URL(value); } catch { throw new TypeError('Invalid HTTP(S) URL.'); }
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash||
    url.href!==value)throw new TypeError('Use a canonical HTTP(S) URL without credentials or fragment.');
  return url;
}
export function validateGscSite(siteUrl) {
  if(typeof siteUrl!=='string'||siteUrl.length>250)throw new TypeError('Invalid Search Console property.');
  if(siteUrl.startsWith('sc-domain:')){
    if(!DOMAIN.test(siteUrl.slice(10)))throw new TypeError('Use sc-domain:example.com for a domain property.');
  }else{
    const url=webUrl(siteUrl);
    if(url.search)throw new TypeError('Search Console property must not contain query parameters.');
  }
  return siteUrl;
}
export function validateInspectionUrl(siteUrl,inspectionUrl) {
  validateGscSite(siteUrl);
  const url=webUrl(inspectionUrl);
  const inside=siteUrl.startsWith('sc-domain:')?
    (url.hostname===siteUrl.slice(10)||url.hostname.endsWith('.'+siteUrl.slice(10))):
    url.href.startsWith(siteUrl)&&url.origin===new URL(siteUrl).origin;
  if(!inside)throw new Error('Inspection URL is outside the registered Search Console property.');
  return url.href;
}
export function validateGscRange(dateFrom,dateTo) {
  if(typeof dateFrom!=='string'||typeof dateTo!=='string'||!DAY.test(dateFrom)||!DAY.test(dateTo))
    throw new TypeError('Use YYYY-MM-DD Search Console reporting dates.');
  const a=Date.parse(dateFrom+'T00:00:00Z'),b=Date.parse(dateTo+'T00:00:00Z');
  if(!Number.isFinite(a)||!Number.isFinite(b)||new Date(a).toISOString().slice(0,10)!==dateFrom||
    new Date(b).toISOString().slice(0,10)!==dateTo||b<a||(b-a)/86400000>=31)
    throw new TypeError('Select a valid Search Console date range of at most 31 days.');
}
async function readGoogle(url,accessToken,request,body) {
  const response=await request(url,{
    method:body===undefined?'GET':'POST',redirect:'error',
    headers:{Authorization:'Bearer '+accessToken,Accept:'application/json',
      ...(body===undefined?{}:{'Content-Type':'application/json'})},
    ...(body===undefined?{}:{body:JSON.stringify(body)}),
  });
  if(!response.ok){
    if([401,403,404].includes(response.status))
      throw new Error('Search Console access denied (HTTP '+response.status+'). Check API enablement, property access and source authorization.');
    if(response.status===400)throw new Error('Search Console request was rejected.');
    throw new Error('Search Console service error (HTTP '+response.status+').');
  }
  let data;
  try{data=await response.json();}catch{throw new Error('Invalid Search Console JSON.');}
  if(!data||typeof data!=='object'||Array.isArray(data)||data.error!==undefined)
    throw new Error('Invalid Search Console response.');
  return data;
}
function parseMetric(row,keys,dateFrom,dateTo){
  if(!row||!Array.isArray(row.keys)||row.keys.length!==keys||
    typeof row.keys[0]!=='string'||!DAY.test(row.keys[0])||row.keys[0]<dateFrom||row.keys[0]>dateTo)
    throw new Error('Invalid Search Console date or dimensions.');
  const {clicks,impressions,ctr,position}=row;
  if(!Number.isSafeInteger(clicks)||clicks<0||!Number.isSafeInteger(impressions)||impressions<0||
    !Number.isFinite(ctr)||ctr<0||ctr>1||!Number.isFinite(position)||position<0)
    throw new Error('Invalid Search Console metrics.');
  return {date:row.keys[0],clicks,impressions,ctr,position};
}
async function queryReport({siteUrl,accessToken,dateFrom,dateTo,dimension,request}) {
  const aggregationType=dimension==='page'?'byPage':'byProperty';
  const dimensions=dimension?['date',dimension]:['date'];
  const result=[],seen=new Set();
  for(let startRow=0;startRow<=MAX_REPORT_ROWS;startRow+=PAGE_LIMIT){
    const data=await readGoogle(SITE_API+encodeURIComponent(siteUrl)+'/searchAnalytics/query',
      accessToken,request,{startDate:dateFrom,endDate:dateTo,dimensions,type:'web',
        aggregationType,dataState:'final',rowLimit:PAGE_LIMIT,startRow});
    if(data.responseAggregationType!==aggregationType)
      throw new Error('Unexpected Search Console aggregation type.');
    const rows=data.rows===undefined?[]:data.rows;
    if(!Array.isArray(rows)||rows.length>PAGE_LIMIT||result.length+rows.length>MAX_REPORT_ROWS)
      throw new Error('Search Console report exceeds the safe row limit; query a shorter date range.');
    for(const row of rows){
      const parsed=parseMetric(row,dimensions.length,dateFrom,dateTo);
      if(dimension){
        const value=row.keys[1];
        if(typeof value!=='string'||!value||value.length>2048)
          throw new Error('Invalid Search Console dimension value.');
        Object.assign(parsed,{dimension,value});
      }
      const key=JSON.stringify(row.keys);
      if(seen.has(key))throw new Error('Duplicate Search Console report row.');
      seen.add(key);
      result.push(parsed);
    }
    if(rows.length<PAGE_LIMIT)return result;
  }
  throw new Error('Search Console pagination was incomplete.');
}
export async function fetchGscReports({siteUrl,accessToken,dateFrom,dateTo,request=fetch}) {
  validateGscSite(siteUrl);
  validateGscRange(dateFrom,dateTo);
  const params={siteUrl,accessToken,dateFrom,dateTo,request};
  const [daily,...breakdowns]=await Promise.all([
    queryReport(params),
    ...GSC_DIMENSIONS.map(dimension=>queryReport({...params,dimension})),
  ]);
  const covered=new Set(daily.map(row=>row.date));
  const breakdown=breakdowns.flat();
  if(breakdown.some(row=>!covered.has(row.date)))
    throw new Error('Search Console breakdown without daily property coverage.');
  return {daily:daily.sort((a,b)=>a.date.localeCompare(b.date)),breakdown};
}

export async function persistGscReports(db,{sourceId,daily,breakdown}) {
  if(!daily.length){
    if(breakdown.length)throw new Error('Search Console breakdown without daily property coverage.');
    return 0;
  }
  const dates=daily.map(row=>row.date),inList=dates.map(()=>'?').join(',');
  const statements=['gsc_daily_history','gsc_breakdown_history'].map(table=>
    db.prepare('DELETE FROM '+table+' WHERE source_id=? AND date IN ('+inList+')').bind(sourceId,...dates));
  const insert=(table,columns,rows)=>{
    const size=Math.floor(100/columns.length);
    for(let i=0;i<rows.length;i+=size){
      const chunk=rows.slice(i,i+size);
      statements.push(db.prepare('INSERT INTO '+table+' ('+columns.join(',')+') VALUES '+
        chunk.map(row=>'('+row.map(()=>'?').join(',')+')').join(',')).bind(...chunk.flat()));
    }
  };
  const metrics=row=>[row.clicks,row.impressions,row.ctr,row.position];
  insert('gsc_daily_history',['source_id','date','clicks','impressions','ctr','position'],
    daily.map(row=>[sourceId,row.date,...metrics(row)]));
  insert('gsc_breakdown_history',['source_id','date','dimension','dimension_value','clicks','impressions','ctr','position'],
    breakdown.map(row=>[sourceId,row.date,row.dimension,row.value,...metrics(row)]));
  await db.batch(statements);
  return daily.length+breakdown.length;
}
async function runWithGscSource({env,googleSub,sourceId,operation,request}) {
  const safeRequest=request??googleFetch(env.GOOGLE_API_RATE_LIMITER,googleSub);
  return executeSourceCollector({env,googleSub,sourceId,collector:{
    id:'gsc-analytics',sourceTypes:['gsc'],
    async collect({source,auth}){
      if(auth.kind!=='oauth'||!auth.token)throw new Error('Search Console OAuth credential required.');
      const siteUrl=validateGscSite(source.externalResourceId);
      const accessToken=await refreshGoogleAccessToken(env,auth.token,safeRequest);
      return operation({siteUrl,accessToken,request:safeRequest});
    }
  }});
}
export async function collectGscSource({env,googleSub,sourceId,dateFrom,dateTo,request}) {
  validateGscRange(dateFrom,dateTo);
  return runWithGscSource({env,googleSub,sourceId,request,operation:async params=>{
    const {daily,breakdown}=await fetchGscReports({...params,dateFrom,dateTo});
    const rowsWritten=await persistGscReports(env.MCP_DB,{sourceId,daily,breakdown});
    return {sourceId,siteUrl:params.siteUrl,dateFrom,dateTo,searchType:'web',dataState:'final',
      timezone:'America/Los_Angeles',rowsWritten,daily,breakdownRows:breakdown.length};
  }});
}
export async function readGscHistory(db,{googleSub,sourceId,dateFrom,dateTo,dimension='query',limit=200,offset=0}) {
  validateGscRange(dateFrom,dateTo);
  if(!GSC_DIMENSIONS.includes(dimension)||!Number.isInteger(limit)||limit<1||limit>500||
    !Number.isSafeInteger(offset)||offset<0)throw new TypeError('Invalid Search Console history filter.');
  const source=await getDataSource(db,googleSub,sourceId);
  if(source.sourceType!=='gsc')throw new Error('This data source is not Search Console.');
  const [daily,rows]=await Promise.all([
    db.prepare('SELECT date,clicks,impressions,ctr,position,collected_at AS collectedAt FROM gsc_daily_history WHERE source_id=? AND date BETWEEN ? AND ? ORDER BY date')
      .bind(sourceId,dateFrom,dateTo).all(),
    db.prepare('SELECT date,dimension,dimension_value AS value,clicks,impressions,ctr,position,collected_at AS collectedAt FROM gsc_breakdown_history WHERE source_id=? AND date BETWEEN ? AND ? AND dimension=? ORDER BY date DESC,clicks DESC,impressions DESC,dimension_value LIMIT ? OFFSET ?')
      .bind(sourceId,dateFrom,dateTo,dimension,limit+1,offset).all(),
  ]);
  const breakdown=rows.results??[],hasMore=breakdown.length>limit;
  return {sourceId,siteUrl:source.externalResourceId,searchType:'web',dataState:'final',
    timezone:'America/Los_Angeles',dimension,aggregationType:dimension==='page'?'byPage':'byProperty',
    daily:daily.results??[],breakdown:breakdown.slice(0,limit),hasMore,nextOffset:hasMore?offset+limit:null};
}
export function getGscSite(args) {
  return runWithGscSource({...args,operation:async({siteUrl,accessToken,request})=>{
    const data=await readGoogle(SITE_API+encodeURIComponent(siteUrl),accessToken,request);
    if(data.siteUrl!==siteUrl||typeof data.permissionLevel!=='string')
      throw new Error('Unexpected Search Console property response.');
    return {sourceId:args.sourceId,siteUrl,permissionLevel:data.permissionLevel};
  }});
}
export function getGscSitemaps(args) {
  return runWithGscSource({...args,operation:async({siteUrl,accessToken,request})=>{
    const data=await readGoogle(SITE_API+encodeURIComponent(siteUrl)+'/sitemaps',accessToken,request);
    const sitemaps=data.sitemap??[];
    if(!Array.isArray(sitemaps)||sitemaps.some(row=>!row||typeof row.path!=='string'))
      throw new Error('Invalid Search Console sitemap response.');
    return {sourceId:args.sourceId,siteUrl,sitemaps};
  }});
}
export function inspectGscUrl(args) {
  return runWithGscSource({...args,operation:async({siteUrl,accessToken,request})=>{
    const inspectionUrl=validateInspectionUrl(siteUrl,args.inspectionUrl);
    const data=await readGoogle(INSPECTION_API,accessToken,request,{inspectionUrl,siteUrl,languageCode:'en-US'});
    if(!data.inspectionResult||typeof data.inspectionResult!=='object'||Array.isArray(data.inspectionResult))
      throw new Error('Invalid Search Console inspection response.');
    return {sourceId:args.sourceId,siteUrl,inspectionUrl,inspectionResult:data.inspectionResult};
  }});
}
