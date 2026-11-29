import { localDay, localHour } from './time.js';
import { getDataSource, configureSourceCollector } from '../data-sources.js';

export function dueSourceRange(scheduledTime, {hour=9,lag=1,days=7}={}) {
  if(localHour(scheduledTime)!==hour)return null;
  const today=new Date(localDay(scheduledTime)+'T00:00:00Z');
  const day=offset=>{
    const d=new Date(today);
    d.setUTCDate(d.getUTCDate()+offset);
    return d.toISOString().slice(0,10);
  };
  return {dateFrom:day(-lag-days+1),dateTo:day(-lag)};
}

export async function setSourceDailyCollection(db,{googleSub,sourceId,enabled},definition) {
  const source=await getDataSource(db,googleSub,sourceId);
  if(source.sourceType!==definition.sourceType)throw new Error('Wrong data source type.');
  if(enabled&&source.authStatus!=='connected')
    throw new Error('Authorize this data source before enabling collection.');
  await configureSourceCollector(db,{googleSub,sourceId,collectorId:definition.collectorId,enabled});
  return {sourceId,enabled};
}

export async function collectScheduledSources(env,range,definition) {
  if(!range)return {skipped:true,reason:definition.collectorId+' is not due'};
  const {results}=await env.MCP_DB.prepare(
    'SELECT ds.source_id AS sourceId, ds.google_sub AS googleSub FROM data_sources ds '+
    'INNER JOIN data_source_collectors c ON c.source_id=ds.source_id AND c.collector_id=? AND c.enabled=1 '+
    "WHERE ds.source_type=? AND ds.enabled=1 AND ds.auth_status='connected' ORDER BY ds.source_id LIMIT 20")
    .bind(definition.collectorId,definition.sourceType).all();
  const runs=[];
  for(const source of results??[]){
    const runId=crypto.randomUUID();
    const claim=await env.MCP_DB.prepare(
      "INSERT OR IGNORE INTO source_collector_runs (run_id,source_id,collector_id,date_from,date_to,trigger_kind,status) VALUES (?,?,?,?,?,'scheduled','running')")
      .bind(runId,source.sourceId,definition.collectorId,range.dateFrom,range.dateTo).run();
    if((claim.meta?.changes??0)!==1){runs.push({sourceId:source.sourceId,skipped:true});continue;}
    try {
      const outcome=await definition.collect({env,googleSub:source.googleSub,sourceId:source.sourceId,...range});
      await env.MCP_DB.prepare("UPDATE source_collector_runs SET status='succeeded',rows_written=?,finished_at=CURRENT_TIMESTAMP WHERE run_id=?")
        .bind(outcome.rowsWritten,runId).run();
      runs.push({sourceId:source.sourceId,status:'succeeded',rowsWritten:outcome.rowsWritten});
    }catch {
      await env.MCP_DB.prepare("UPDATE source_collector_runs SET status='failed',error_code='collection_failed',finished_at=CURRENT_TIMESTAMP WHERE run_id=?")
        .bind(runId).run();
      runs.push({sourceId:source.sourceId,status:'failed'});
    }
  }
  return {...range,runs};
}
