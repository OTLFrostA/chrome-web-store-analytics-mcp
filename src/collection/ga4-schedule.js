import { collectGa4Source } from './ga4.js';
import { dueSourceRange, setSourceDailyCollection, collectScheduledSources } from './source-schedule.js';

const definition={sourceType:'ga4',collectorId:'ga4-analytics',collect:collectGa4Source};
export function dueGa4Range(scheduledTime) {
  return dueSourceRange(scheduledTime);
}
export function setGa4DailyCollection(db,args) {
  return setSourceDailyCollection(db,args,definition);
}
export function collectScheduledGa4(env,scheduledTime) {
  return collectScheduledSources(env,dueGa4Range(scheduledTime),definition);
}
