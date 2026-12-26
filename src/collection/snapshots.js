import { localDay } from "./time.js";

const MAX_JSON_BYTES = 1_500_000;

function boundedJson(value) {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string" || new TextEncoder().encode(serialized).length > MAX_JSON_BYTES) {
    throw new Error("External query response is too large for D1; it was not marked as persisted.");
  }
  return serialized;
}

export async function saveRatingSnapshot(db, googleSub, itemId, summary, now = Date.now()) {
  const date = localDay(now);
  await db.prepare(`INSERT INTO rating_history (google_sub,item_id,date,summary_json)
    VALUES (?,?,?,?) ON CONFLICT(google_sub,item_id,date)
    DO UPDATE SET summary_json=excluded.summary_json,collected_at=CURRENT_TIMESTAMP`)
    .bind(googleSub,itemId,date,boundedJson(summary)).run();
  return { date, saved: true };
}

export async function saveStatusEvent(db, googleSub, itemId, status) {
  const payload = boundedJson(status);
  const prior = await db.prepare(`SELECT status_json AS statusJson FROM extension_status_events
    WHERE google_sub=? AND item_id=? ORDER BY id DESC LIMIT 1`)
    .bind(googleSub,itemId).first();
  if (prior?.statusJson === payload) return { changed: false, saved: true };
  await db.prepare(`INSERT INTO extension_status_events
    (google_sub,item_id,status_json) VALUES (?,?,?)`)
    .bind(googleSub,itemId,payload).run();
  return { changed: true, saved: true };
}

export async function saveWebStoreSearchSnapshot(db, googleSub, itemId,
  keyword, locale, results, now = Date.now()) {
  const date = localDay(now);
  await db.prepare(`INSERT INTO webstore_search_snapshots
    (google_sub,item_id,date,keyword,locale,results_json)
    VALUES (?,?,?,?,?,?) ON CONFLICT(google_sub,item_id,date,keyword,locale)
    DO UPDATE SET results_json=excluded.results_json,collected_at=CURRENT_TIMESTAMP`)
    .bind(googleSub,itemId,date,keyword,locale,boundedJson(results)).run();
  return { date, saved: true };
}

// Legacy chunked snapshots remain readable during their seven-day retention window.
const CHUNK_MARKER = "__cws_chunked_snapshot_v1";
const COMPACT_VERSION = 2;
const RAW_RETENTION_DAYS = 7;
const COMPACT_RETENTION_DAYS = 30;
const MAX_ORGANIC_RESULTS = 100;

function shortString(value, max) {
  return typeof value === "string" ? value.slice(0, max) : null;
}

export function compactGoogleSearchRecord(record) {
  const organic = [record?.organic, record?.organic_results, record?.results?.organic]
    .find(Array.isArray) ?? [];
  const results = organic.slice(0, MAX_ORGANIC_RESULTS).map((row, index) => {
    const result = {title: shortString(row?.title, 300),
      link: shortString(row?.link ?? row?.url, 2048)};
    for (const field of ["global_rank", "position", "rank"]) {
      const n = Number(row?.[field]);
      if (Number.isInteger(n) && n > 0 && n <= 100) result[field] = n;
    }
    if (!("global_rank" in result || "position" in result || "rank" in result))
      result.position = index + 1;
    return result;
  });
  return {storageVersion: COMPACT_VERSION,
    keyword: shortString(record?.keyword ?? record?.input?.keyword ??
      record?.general?.query ?? record?.query ?? record?.search_query, 120),
    status: record?.error || record?.status === "error" ? "provider_error" :
      organic.length ? "ok" : "missing_organic_results",
    resultCount: organic.length,
    organic: results};
}

export async function saveGoogleSearchSnapshots(db, googleSub, itemId, date,
  snapshotId, records) {
  if (!records.length) return 0;
  const parentSql = `INSERT INTO google_search_snapshots
    (google_sub,item_id,date,keyword,market,device,snapshot_id,payload_json)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(google_sub,item_id,date,keyword,market,device)
    DO UPDATE SET snapshot_id=excluded.snapshot_id,payload_json=excluded.payload_json,
    collected_at=CURRENT_TIMESTAMP`;
  // Each compact record is an atomic acknowledgement. No new raw chunks are written.
  // Rank history is still calculated from the unmodified provider record.
  for (const {keyword,market,device,payload} of records) {
    const payloadJson = boundedJson(compactGoogleSearchRecord(payload));
    await db.prepare(parentSql).bind(googleSub,itemId,date,keyword,market,device,
      snapshotId,payloadJson).run();
  }
  return records.length;
}

function cutoffDate(now, days) {
  const date = new Date(localDay(now) + "T00:00:00Z");
  date.setUTCDate(date.getUTCDate() - days + 1);
  return date.toISOString().slice(0,10);
}

// Run independently of provider polling, even for inactive accounts. Limit each
// delete to 200 rows; hourly invocations steadily clear any large legacy backlog.
// Delete parent markers before fragments so reads cannot encounter dangling markers.
export async function pruneGoogleSearchSnapshots(db, now = Date.now()) {
  const rawCutoff = cutoffDate(now, RAW_RETENTION_DAYS);
  const compactCutoff = cutoffDate(now, COMPACT_RETENTION_DAYS);
  const parent = await db.prepare(`DELETE FROM google_search_snapshots WHERE rowid IN (
    SELECT rowid FROM google_search_snapshots
    WHERE date < ? OR (date < ? AND substr(payload_json,1,20) <> '{"storageVersion":2,')
    LIMIT 200)`).bind(compactCutoff,rawCutoff).run();
  const chunks = await db.prepare(`DELETE FROM google_search_snapshot_chunks WHERE rowid IN (
    SELECT c.rowid FROM google_search_snapshot_chunks c
    WHERE NOT EXISTS (SELECT 1 FROM google_search_snapshots s WHERE
      s.google_sub=c.google_sub AND s.item_id=c.item_id AND s.date=c.date
      AND s.keyword=c.keyword AND s.market=c.market AND s.device=c.device
      AND s.snapshot_id=c.snapshot_id AND substr(s.payload_json,1,20) <> '{"storageVersion":2,')
    LIMIT 200)`).bind().run();
  return {snapshots: Number(parent.meta?.changes ?? 0), chunks: Number(chunks.meta?.changes ?? 0)};
}

export async function getRatingHistory(db, googleSub, itemId, days = 90) {
  const {results} = await db.prepare(`SELECT date,summary_json AS summaryJson,collected_at AS collectedAt
    FROM rating_history WHERE google_sub=? AND item_id=? AND date >= date('now',?)
    ORDER BY date DESC LIMIT 365`).bind(googleSub,itemId,'-'+days+' days').all();
  return (results??[]).map(({summaryJson,...row})=>({...row,summary:JSON.parse(summaryJson)}));
}

export async function getStatusEvents(db, googleSub, itemId, limit = 100) {
  const {results} = await db.prepare(`SELECT id,observed_at AS observedAt,status_json AS statusJson
    FROM extension_status_events WHERE google_sub=? AND item_id=?
    ORDER BY id DESC LIMIT ?`).bind(googleSub,itemId,limit).all();
  return (results??[]).map(({statusJson,...row})=>({...row,status:JSON.parse(statusJson)}));
}

export async function getWebStoreSearchSnapshots(db, googleSub, itemId, days = 30) {
  const {results} = await db.prepare(`SELECT date,keyword,locale,results_json AS resultsJson,
    collected_at AS collectedAt FROM webstore_search_snapshots
    WHERE google_sub=? AND item_id=? AND date >= date('now',?)
    ORDER BY date DESC,keyword LIMIT 100`)
    .bind(googleSub,itemId,'-'+days+' days').all();
  return (results??[]).map(({resultsJson,...row})=>({...row,results:JSON.parse(resultsJson)}));
}

export async function getGoogleSearchSnapshots(db, googleSub, itemId, days = 30, limit = 30) {
  const {results} = await db.prepare(`SELECT date,keyword,market,device,snapshot_id AS snapshotId,
    payload_json AS payloadJson,collected_at AS collectedAt
    FROM google_search_snapshots
    WHERE google_sub=? AND item_id=? AND date >= date('now',?)
    ORDER BY date DESC,keyword LIMIT ?`)
    .bind(googleSub,itemId,'-'+days+' days',limit).all();
  const output = [];
  for (const {payloadJson,...row} of results??[]) {
    let payload = JSON.parse(payloadJson);
    const count = payload && typeof payload === "object" && !Array.isArray(payload) &&
      Object.keys(payload).length === 1 ? payload[CHUNK_MARKER] : null;
    if (Number.isInteger(count) && count > 0) {
      const {results:parts} = await db.prepare(`SELECT part_index AS partIndex,
        chunk_text AS chunkText FROM google_search_snapshot_chunks
        WHERE google_sub=? AND item_id=? AND date=? AND keyword=? AND market=? AND device=?
        AND snapshot_id=? ORDER BY part_index`).bind(
        googleSub,itemId,row.date,row.keyword,row.market,row.device,row.snapshotId).all();
      if (!parts || parts.length !== count || parts.some((part,i)=>part.partIndex!==i)) {
        throw new Error("Bright Data snapshot chunks are incomplete.");
      }
      payload = JSON.parse(parts.map(part=>part.chunkText).join(""));
    }
    output.push({...row,payload:payload?.storageVersion === COMPACT_VERSION ? payload : compactGoogleSearchRecord(payload)});
  }
  return output;
}
