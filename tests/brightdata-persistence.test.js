import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {submitBrightDataRankings,pollBrightDataRun} from "../src/collection/brightdata.js";
import {saveGoogleSearchSnapshots,getGoogleSearchSnapshots,compactGoogleSearchRecord,pruneGoogleSearchSnapshots} from "../src/collection/snapshots.js";

const itemId="ldpbiafkgjlaooeplkiooljccpalpkgf";
const now=Date.UTC(2026,10,4,16);
const runId="test-brightdata-e2e";

function setup(){
  const sqlite=new DatabaseSync(":memory:");
  for(const path of ["schema.sql","migrations/0001_collectors.sql",
    "migrations/0002_google_search.sql","migrations/0004_unified_queries.sql","migrations/0005_google_search_snapshot_chunks.sql"]){
    sqlite.exec(readFileSync(new URL("../"+path,import.meta.url),"utf8"));
  }
  sqlite.prepare("INSERT INTO user_extensions (google_sub,item_id,publisher_id,store_url) VALUES (?,?,?,?)")
    .run("alice",itemId,"publisher-a","https://example.test/extension");
  sqlite.prepare("INSERT INTO collector_runs (run_id,google_sub,item_id,task_id,date,trigger_kind,status) VALUES (?,?,?,?,?,'manual','running')")
    .run(runId,"alice",itemId,"google-search-ranking","2026-11-04");
  const db={
    prepare(sql){return {bind(...args){const stmt=sqlite.prepare(sql);return {
      async first(){return stmt.get(...args)??null;},
      async all(){return {results:stmt.all(...args)};},
      async run(){return {meta:{changes:Number(stmt.run(...args).changes)}};},
    };}};},
    async batch(statements){
      sqlite.exec("BEGIN");
      try{const values=[];for(const s of statements)values.push(await s.run());sqlite.exec("COMMIT");return values;}
      catch(err){sqlite.exec("ROLLBACK");throw err;}
    },
  };
  const kvValues=new Map();
  const kv={async put(k,v){kvValues.set(k,v);},async get(k,kind){
    const value=kvValues.get(k);return kind==="json" && value ? JSON.parse(value) : value??null;
  },async delete(k){kvValues.delete(k);}};
  return {db,sqlite,kv,kvValues};
}

test("Bright Data only acknowledges a result after the compact organic record is stored",async()=>{
  const {db,sqlite,kv,kvValues}=setup();
  try{
    const env={MCP_DB:db,OAUTH_KV:kv};
    const keywords=[{keyword:"gemini exporter",market:"us/en",device:"desktop"}];
    const submitted=await submitBrightDataRankings({
      env,googleSub:"alice",item:{itemId},runId,now,keywords,apiKey:"fixture",
      request:async()=>Response.json({snapshot_id:"sd_example123"}),
    });
    assert.equal(submitted.status,"pending");
    const providerRecord={keyword:"gemini exporter",organic:[
      {position:1,title:"Other",link:"https://example.test/other",description:"first result"},
      {position:2,title:"Our extension",link:"https://chromewebstore.google.com/detail/"+itemId},
    ],extraMetadata:{domain:"google.com",total:2}};
    const request=async url=>url.includes("/progress/") ?
      Response.json({status:"ready"}) : Response.json([providerRecord]);
    const failingDb={...db,prepare(sql){
      if(sql.includes("INSERT INTO google_search_snapshots"))throw new Error("D1 temporarily unavailable");
      return db.prepare(sql);
    }};
    await assert.rejects(pollBrightDataRun({env:{...env,MCP_DB:failingDb},
      googleSub:"alice",itemId,runId,apiKey:"fixture",request}),/brightdata_poll_failed_snapshot_persist_unknown/);
    assert.equal(kvValues.has("brightdata-job:v1:"+runId),true);
    assert.equal(sqlite.prepare("SELECT status FROM google_search_history").get().status,"pending");
    assert.equal(sqlite.prepare("SELECT status FROM collector_runs").get().status,"running");

    const finished=await pollBrightDataRun({env,googleSub:"alice",itemId,
      runId,apiKey:"fixture",request});
    assert.equal(finished.status,"succeeded");
    const snapshot=sqlite.prepare("SELECT payload_json AS payload FROM google_search_snapshots WHERE google_sub='alice'").get();
    assert.deepEqual(JSON.parse(snapshot.payload),compactGoogleSearchRecord(providerRecord));
    assert.equal(sqlite.prepare("SELECT rank FROM google_search_history").get().rank,2);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM google_search_snapshots WHERE google_sub='bob'").get().n,0);
    assert.equal(sqlite.prepare("SELECT status FROM collector_runs").get().status,"succeeded");
    assert.equal(kvValues.size,0);
  }finally{sqlite.close();}
});


// Snapshot reads use SQLite date('now'); keep these fixtures inside the queried window.
const snapshotDate=new Date().toISOString().slice(0,10);

test("oversize Bright Data records remain bounded and are never chunked",async()=>{
  const {db,sqlite}=setup();
  try {
    const giant={keyword:"gemini exporter",organic:[{position:1,title:"Our extension",
      link:"https://chromewebstore.google.com/detail/"+itemId,
      description:"🌟搜索记录".repeat(175_000)}],metadata:{complete:true}};
    const entry={keyword:"gemini exporter",market:"us/en",device:"desktop",payload:giant};
    const write=()=>saveGoogleSearchSnapshots(db,"alice",itemId,snapshotDate,"sd_testbig",[entry]);
    assert.equal(await write(),1);
    const stored=await getGoogleSearchSnapshots(db,"alice",itemId,30,10);
    assert.deepEqual(stored[0].payload,{storageVersion:2,keyword:"gemini exporter",
      status:"ok",resultCount:1,organic:[{title:"Our extension",
        link:"https://chromewebstore.google.com/detail/"+itemId,position:1}]});
    assert.equal(await write(),1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM google_search_snapshot_chunks").get().n,0);
    assert.ok(sqlite.prepare("SELECT length(payload_json) AS n FROM google_search_snapshots").get().n<500);
  } finally {sqlite.close();}
});

test("compaction handles alternate provider shapes and bounds organic fields",()=>{
  const record={input:{keyword:"test"},results:{organic:Array.from({length:110},(_,i)=>({
    title:"x".repeat(2000),url:"https://example.test/"+ "a".repeat(5000),global_rank:i+1,
    description:"ignore",
  }))}};
  const result=compactGoogleSearchRecord(record);
  assert.equal(result.resultCount,110);
  assert.equal(result.organic.length,100);
  assert.equal(result.organic[0].title.length,300);
  assert.equal(result.organic[0].link.length,2048);
  assert.equal(result.organic[0].global_rank,1);
  assert.equal(result.organic[0].description,undefined);
  assert.equal(compactGoogleSearchRecord({error:"secret"}).status,"provider_error");
});

test("retention preserves compact history for 30 days and legacy chunks for 7",async()=>{
  const {db,sqlite}=setup();
  try {
    const today="2026-12-26";
    const insert=sqlite.prepare("INSERT INTO google_search_snapshots (google_sub,item_id,date,keyword,market,device,snapshot_id,payload_json) VALUES (?,?,?,?,?,?,?,?)");
    const chunk=sqlite.prepare("INSERT INTO google_search_snapshot_chunks (google_sub,item_id,date,keyword,market,device,snapshot_id,part_index,chunk_text) VALUES (?,?,?,?,?,?,?,?,?)");
    for(const [date,keyword,legacy] of [["2026-11-26","expired compact",false],
      ["2026-11-27","keep compact",false],["2026-12-19","expired raw",true],["2026-12-20","keep raw",true]]){
      const base=["alice",itemId,date,keyword,"us/en","desktop","sd_test123"];
      insert.run(...base,legacy?'{"__cws_chunked_snapshot_v1":1}':JSON.stringify(compactGoogleSearchRecord({keyword})));
      if(legacy)chunk.run(...base,0,'{"organic":[]}');
    }
    chunk.run("alice",itemId,today,"orphan","us/en","desktop","sd_orphan",0,"{}");
    sqlite.prepare("INSERT INTO google_search_history (google_sub,item_id,date,keyword,market,device,status) VALUES (?,?,?,?,?,?,?)")
      .run("alice",itemId,"2026-11-01","old history","us/en","desktop","not_found");
    const cleaned=await pruneGoogleSearchSnapshots(db,Date.UTC(2026,11,26,16));
    assert.deepEqual(cleaned,{snapshots:2,chunks:2});
    assert.deepEqual(sqlite.prepare("SELECT keyword FROM google_search_snapshots ORDER BY keyword").all().map(r=>r.keyword),["keep compact","keep raw"]);
    assert.equal(sqlite.prepare("SELECT keyword FROM google_search_snapshot_chunks").get().keyword,"keep raw");
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM google_search_history").get().n,1);
    assert.deepEqual(await pruneGoogleSearchSnapshots(db,Date.UTC(2026,11,26,16)),{snapshots:0,chunks:0});
  } finally {sqlite.close();}
});
