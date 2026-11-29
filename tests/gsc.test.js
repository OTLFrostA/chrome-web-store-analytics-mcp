import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createDataSource, getDataSource, sourceDefinition } from '../src/data-sources.js';
import { beginSourceOAuth, completeSourceOAuth } from '../src/source-oauth.js';
import { authorizeDataSource } from '../src/authorization-manager.js';
import { fetchGscReports, persistGscReports, readGscHistory, validateGscSite, validateInspectionUrl,
  validateGscRange, collectGscSource, getGscSite, getGscSitemaps, inspectGscUrl } from '../src/collection/gsc.js';
import { dueGscRange, setGscDailyCollection } from '../src/collection/gsc-schedule.js';
import { collectScheduledSources } from '../src/collection/source-schedule.js';
import { readGa4History } from '../src/collection/ga4.js';

const site='sc-domain:example.com';
const scope='https://www.googleapis.com/auth/webmasters.readonly';
const dateFrom='2026-11-20',dateTo='2026-11-21';
const migrations=['0006_data_sources.sql','0007_source_oauth_state.sql','0008_app_user_identity.sql',
  '0009_ga4.sql','0010_google_sub_ownership.sql','0011_gsc.sql'];
const sql=name=>readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8');
const names=['data_sources','data_source_collectors','data_source_authorizations','source_oauth_states',
  'ga4_daily_history','ga4_channel_history','source_collector_runs'];
function migrate(db,name){
  db.exec('BEGIN');
  try{db.exec(sql(name));db.exec('COMMIT');}
  catch(error){db.exec('ROLLBACK');throw error;}
}
function fixture(includeGsc=true){
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys=ON');
  for(const name of includeGsc?migrations:migrations.slice(0,-1))migrate(sqlite,name);
  const db={
    prepare(query){
      const stmt=sqlite.prepare(query);
      return {bind(...args){
        assert.ok(args.length<=100,'D1 parameter limit');
        const run=()=>({meta:{changes:Number(stmt.run(...args).changes)}});
        return{run,async first(){return stmt.get(...args)??null;},async all(){return{results:stmt.all(...args)};}};
      }};
    },
    async batch(statements){
      sqlite.exec('BEGIN');
      try{const out=statements.map(s=>s.run());sqlite.exec('COMMIT');return out;}
      catch(error){sqlite.exec('ROLLBACK');throw error;}
    },
  };
  const kv=new Map();
  const env={MCP_DB:db,MCP_RESOURCE:'https://example.com/mcp',GOOGLE_CLIENT_ID:'client',GOOGLE_CLIENT_SECRET:'secret',
    SCHEDULE_TOKEN_KEY:btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    OAUTH_KV:{async put(k,v){kv.set(k,v);},async get(k,format){const v=kv.get(k);return v&&format==='json'?JSON.parse(v):v;},async delete(k){kv.delete(k);}}};
  return {sqlite,db,env,kv};
}
async function addGsc(db,googleSub='alice',externalResourceId=site){
  return createDataSource(db,{googleSub,sourceType:'gsc',externalResourceId,displayName:'Search Console'});
}
async function connect(env,source,googleSub='alice'){
  await authorizeDataSource({env,googleSub,sourceId:source.sourceId,token:'refresh',
    grantedScopes:[scope],providerAccountId:'provider-user'});
}
const metric=(date,extra=[],clicks=1,impressions=5)=>({
  keys:[date,...extra],clicks,impressions,ctr:clicks/impressions,position:3.5,
});
function mockReport(url,opts){
  assert.equal(url,'https://www.googleapis.com/webmasters/v3/sites/'+encodeURIComponent(site)+'/searchAnalytics/query');
  assert.equal(opts.redirect,'error');
  assert.equal(opts.headers.Authorization,'Bearer access');
  const body=JSON.parse(opts.body);
  assert.equal(body.type,'web');
  assert.equal(body.dataState,'final');
  assert.equal(body.aggregationType,body.dimensions[1]==='page'?'byPage':'byProperty');
  const dim=body.dimensions[1];
  const value={query:'gemini exporter',page:'https://example.com/',country:'usa',device:'DESKTOP'}[dim];
  return Response.json({responseAggregationType:body.aggregationType,
    rows:[metric(dateFrom,dim?[value]:[],dim?1:2,dim?5:10)]});
}
test('0011 preserves every existing FK table, active grants, states, indexes and history',async()=>{
  const {sqlite,db}=fixture(false);
  for(const [sub,id] of [['alice','a'],['bob','b']]){
    sqlite.prepare("INSERT INTO data_sources(source_id,google_sub,source_type,provider,external_resource_id,display_name,auth_status) VALUES(?,?,'ga4','google','123','GA4','connected')").run(id,sub);
    sqlite.prepare("INSERT INTO data_source_authorizations(source_id,google_sub,provider,auth_kind,provider_account_id,granted_scopes,status) VALUES(?,?,'google','oauth','provider','[\"scope\"]','connected')").run(id,sub);
    sqlite.prepare("INSERT INTO data_source_collectors(source_id,collector_id,enabled) VALUES(?,'ga4-analytics',1)").run(id);
    sqlite.prepare("INSERT INTO source_oauth_states(state,google_sub,source_id,expires_at) VALUES(?,?,?,unixepoch()+600)").run('state-'+id,sub,id);
    sqlite.prepare("INSERT INTO ga4_daily_history(source_id,date,sessions) VALUES(?,'2026-11-20',5)").run(id);
    sqlite.prepare("INSERT INTO ga4_channel_history(source_id,date,source_medium,sessions,active_users) VALUES(?,'2026-11-20','google / organic',2,1)").run(id);
    sqlite.prepare("INSERT INTO source_collector_runs(run_id,source_id,collector_id,date_from,date_to,trigger_kind,status,rows_written) VALUES(?,?,'ga4-analytics','2026-11-20','2026-11-20','scheduled','succeeded',2)").run('run-'+id,id);
  }
  const before=names.map(name=>sqlite.prepare('SELECT * FROM '+name+' ORDER BY 1').all());
  migrate(sqlite,migrations.at(-1));
  assert.deepEqual(names.map(name=>sqlite.prepare('SELECT * FROM '+name+' ORDER BY 1').all()),before);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(),[]);
  for(const name of ['idx_data_sources_owner','idx_source_oauth_states_expiry','idx_ga4_channel_date','idx_gsc_breakdown_lookup'])
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM sqlite_master WHERE name=?').get(name).n,1);
  const ga4=await readGa4History(db,{googleSub:'alice',sourceId:'a',dateFrom,dateTo});
  assert.equal(ga4.daily[0].sessions,5);
  assert.equal(ga4.channels[0].sessions,2);
  const gsc=await addGsc(db);
  assert.equal(gsc.sourceType,'gsc');
  assert.equal((await addGsc(db)).sourceId,gsc.sourceId);
  assert.throws(()=>sqlite.prepare("INSERT INTO data_sources(source_id,google_sub,source_type,provider,external_resource_id,display_name) VALUES('bad','alice','unknown','google','x','X')").run(),/CHECK/);
  sqlite.prepare("DELETE FROM data_sources WHERE source_id='a'").run();
  for(const table of names.slice(1))assert.equal(sqlite.prepare('SELECT count(*) AS n FROM '+table+' WHERE source_id=?').get('a').n,0);
  assert.equal((await getDataSource(db,'bob','b')).authStatus,'connected');
  sqlite.close();
});
test('Search Console scope is source-specific and OAuth callback uses the existing verified state',async()=>{
  const {sqlite,db,env}=fixture();
  const source=await addGsc(db);
  assert.deepEqual(sourceDefinition('gsc').scopes,[scope]);
  const start=await beginSourceOAuth({env,googleSub:'alice',sourceId:source.sourceId,baseUrl:env.MCP_RESOURCE});
  const url=new URL(start.authorizationUrl);
  assert.deepEqual(url.searchParams.get('scope').split(' '),['openid','email',scope]);
  assert.equal(url.searchParams.get('redirect_uri'),'https://example.com/source-oauth/callback');
  await assert.rejects(beginSourceOAuth({env,googleSub:'bob',sourceId:source.sourceId,baseUrl:env.MCP_RESOURCE}),/not found/);
  const callback=new Request('https://example.com/source-oauth/callback?state='+url.searchParams.get('state')+'&code=test');
  const result=await completeSourceOAuth(callback,env,{
    requestToken:async()=>Response.json({access_token:'access',refresh_token:'refresh',scope:'openid email '+scope}),
    requestIdentity:async()=>Response.json({sub:'provider-sub',email_verified:true}),
  });
  assert.equal(result.status,'connected');
  assert.equal((await getDataSource(db,'alice',source.sourceId)).authStatus,'connected');
  sqlite.close();
});
test('property and inspection validation reject foreign URLs and malformed dates',()=>{
  assert.equal(validateGscSite(site),site);
  assert.equal(validateGscSite('https://example.com/blog/'),'https://example.com/blog/');
  for(const bad of ['sc-domain:example.com.evil/','sc-domain:https://example.com','sc-domain:','https://example.com','https://user@example.com/','https://example.com/?a=b','ftp://example.com/'])
    assert.throws(()=>validateGscSite(bad),undefined,bad);
  assert.equal(validateInspectionUrl(site,'https://www.example.com/foo'),'https://www.example.com/foo');
  for(const bad of ['https://example.com.evil/','https://notexample.com/','https://example.com@evil.com/','https://example.com/#x'])
    assert.throws(()=>validateInspectionUrl(site,bad));
  assert.throws(()=>validateInspectionUrl('https://example.com/blog/','https://example.com/blogger/'));
  assert.throws(()=>validateInspectionUrl('https://example.com/','http://example.com/'));
  for(const pair of [['2026-02-30','2026-03-01'],['2026-11-21','2026-11-20'],['2026-10-01','2026-11-01']])
    assert.throws(()=>validateGscRange(...pair));
});
test('five independent finalized reports preserve property and page aggregation and missing dates',async()=>{
  const requests=[];
  const result=await fetchGscReports({siteUrl:site,accessToken:'access',dateFrom,dateTo,request:async(url,opts)=>{
    requests.push(JSON.parse(opts.body));return mockReport(url,opts);
  }});
  assert.equal(requests.length,5);
  assert.deepEqual(result.daily,[{date:dateFrom,clicks:2,impressions:10,ctr:.2,position:3.5}]);
  assert.equal(result.breakdown.length,4);
  assert.ok(result.breakdown.every(row=>row.clicks===1&&row.impressions===5));
  assert.equal(result.breakdown.find(r=>r.dimension==='query').value,'gemini exporter');
});
test('Search Console pagination, valid empty reports and malformed responses fail safely',async()=>{
  const params={siteUrl:site,accessToken:'access',dateFrom,dateTo};
  const seen=[];
  const result=await fetchGscReports({...params,request:async(url,opts)=>{
    const body=JSON.parse(opts.body),dim=body.dimensions[1];
    if(!dim)return Response.json({responseAggregationType:'byProperty',rows:[metric(dateFrom)]});
    if(dim==='query'){
      seen.push(body.startRow);
      const rows=body.startRow===0?Array.from({length:1000},(_,i)=>metric(dateFrom,['query-'+i])):[metric(dateFrom,['last'])];
      return Response.json({responseAggregationType:'byProperty',rows});
    }
    return Response.json({responseAggregationType:body.aggregationType});
  }});
  assert.deepEqual(seen,[0,1000]);
  assert.equal(result.breakdown.length,1001);
  const empty=await fetchGscReports({...params,request:async(url,opts)=>Response.json({responseAggregationType:JSON.parse(opts.body).aggregationType})});
  assert.deepEqual(empty,{daily:[],breakdown:[]});
  await assert.rejects(fetchGscReports({...params,request:async()=>new Response('private', {status:403})}),/access denied/);
  for(const malformed of [{},{responseAggregationType:'byProperty',rows:null},{responseAggregationType:'byProperty',rows:[metric('2026-11-30')]},
    {responseAggregationType:'byProperty',rows:[{...metric(dateFrom),clicks:-1}]}]){
    await assert.rejects(fetchGscReports({...params,request:async()=>Response.json(malformed)}));
  }
});
test('analytics query and metadata tools use only the source-bound grant and persist reports',async()=>{
  const {sqlite,db,env}=fixture();
  const a=await addGsc(db),b=await addGsc(db,'bob');
  await connect(env,a);
  let calls=0;
  const request=async(url,opts)=>{
    calls++;
    if(url==='https://oauth2.googleapis.com/token'){
      assert.equal(opts.body.get('refresh_token'),'refresh');
      return Response.json({access_token:'access'});
    }
    if(url.endsWith('/searchAnalytics/query'))return mockReport(url,opts);
    if(url.endsWith('/sitemaps'))return Response.json({sitemap:[{path:'https://example.com/sitemap.xml',errors:'0'}]});
    if(url.includes('/urlInspection/'))return Response.json({inspectionResult:{indexStatusResult:{verdict:'PASS'}}});
    return Response.json({siteUrl:site,permissionLevel:'siteOwner'});
  };
  const args={env,googleSub:'alice',sourceId:a.sourceId,request};
  const queried=await collectGscSource({...args,dateFrom,dateTo});
  assert.equal(queried.rowsWritten,5);
  assert.equal(queried.daily[0].clicks,2);
  const saved=await readGscHistory(db,{googleSub:'alice',sourceId:a.sourceId,dateFrom,dateTo});
  assert.equal(saved.breakdown[0].value,'gemini exporter');
  assert.equal((await readGscHistory(db,{googleSub:'bob',sourceId:b.sourceId,dateFrom,dateTo})).daily.length,0);
  const before=calls;
  await assert.rejects(collectGscSource({...args,googleSub:'bob',dateFrom,dateTo}),/not found/);
  await assert.rejects(readGscHistory(db,{googleSub:'bob',sourceId:a.sourceId,dateFrom,dateTo}),/not found/);
  assert.equal(calls,before);
  assert.equal((await getGscSite(args)).permissionLevel,'siteOwner');
  assert.equal((await getGscSitemaps(args)).sitemaps.length,1);
  assert.equal((await inspectGscUrl({...args,inspectionUrl:'https://example.com/'})).inspectionResult.indexStatusResult.verdict,'PASS');
  await assert.rejects(inspectGscUrl({...args,inspectionUrl:'https://evil.com/'}),/outside/);
  await persistGscReports(db,{sourceId:a.sourceId,daily:[],breakdown:[]});
  assert.equal((await readGscHistory(db,{googleSub:'alice',sourceId:a.sourceId,dateFrom,dateTo})).daily.length,1);
  await persistGscReports(db,{sourceId:a.sourceId,daily:[{date:dateFrom,clicks:0,impressions:1,ctr:0,position:4}],breakdown:[]});
  const replaced=await readGscHistory(db,{googleSub:'alice',sourceId:a.sourceId,dateFrom,dateTo});
  assert.equal(replaced.daily[0].clicks,0);
  assert.equal(replaced.breakdown.length,0);
  sqlite.close();
});
test('GSC schedule is DST-safe, uses final-data lag, and shares source-isolated scheduler',async()=>{
  assert.deepEqual(dueGscRange(Date.UTC(2026,10,29,17)),{dateFrom:'2026-11-20',dateTo:'2026-11-26'});
  assert.deepEqual(dueGscRange(Date.UTC(2026,6,7,16)),{dateFrom:'2026-06-28',dateTo:'2026-07-04'});
  assert.equal(dueGscRange(Date.UTC(2026,10,29,16)),null);
  const {sqlite,db,env}=fixture();
  const a=await addGsc(db),b=await addGsc(db,'bob');
  await assert.rejects(setGscDailyCollection(db,{googleSub:'alice',sourceId:a.sourceId,enabled:true}),/Authorize/);
  await connect(env,a);
  await connect(env,b,'bob');
  await setGscDailyCollection(db,{googleSub:'alice',sourceId:a.sourceId,enabled:true});
  const ga4=await createDataSource(db,{googleSub:'alice',sourceType:'ga4',externalResourceId:'123',displayName:'GA4'});
  await assert.rejects(setGscDailyCollection(db,{googleSub:'alice',sourceId:ga4.sourceId,enabled:true}),/Wrong data source/);
  const collected=[],definition={sourceType:'gsc',collectorId:'gsc-analytics',collect:async args=>{
    collected.push(args);return {rowsWritten:5};
  }};
  const range=dueGscRange(Date.UTC(2026,10,29,17));
  const result=await collectScheduledSources(env,range,definition);
  assert.equal(result.runs[0].status,'succeeded');
  assert.equal(collected.length,1);
  assert.equal(collected[0].sourceId,a.sourceId);
  assert.equal(collected[0].googleSub,'alice');
  assert.equal((await collectScheduledSources(env,range,definition)).runs[0].skipped,true);
  sqlite.close();
});
