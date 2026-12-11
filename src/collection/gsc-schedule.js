import { collectGscSource } from './gsc.js';
import { dueSourceRange, setSourceDailyCollection, collectScheduledSources } from './source-schedule.js';

const definition={sourceType:'gsc',collectorId:'gsc-analytics',collect:collectGscSource};
// Search Console typically finalizes reports after two to three days.
export function dueGscRange(scheduledTime) {
  return dueSourceRange(scheduledTime,{lag:3});
}
export function setGscDailyCollection(db,args) {
  return setSourceDailyCollection(db,args,definition);
}
export function collectScheduledGsc(env,scheduledTime) {
  return collectScheduledSources(env,dueGscRange(scheduledTime),definition);
}
