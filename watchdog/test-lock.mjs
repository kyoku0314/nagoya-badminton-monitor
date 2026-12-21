import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const source = await readFile(new URL("./src/index.js", import.meta.url), "utf8");
const { WatchdogLock } = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
let now = Date.parse("2026-12-07T10:00:00Z");
Date.now = () => now;
let lease = 0, queue = Promise.resolve(), dispatches = 0;
const storage = {transaction(fn) {
  const task = queue.then(() => fn({get: async () => lease, put: async (_,v) => {lease=v;}}));
  queue = task.catch(() => {});
  return task;
}};
const state = new Map();
const env = {GITHUB_TOKEN:"offline", WATCHDOG_STATE:{get:async k=>state.get(k),put:async(k,v)=>state.set(k,v)}};
let runs = [], heartbeat = null, nextRuns, reads=0;
let jobs = [], nextJobs;
const notices = [];
globalThis.fetch = async (url, options) => {
  if (url === "https://offline.invalid/discord") {
    notices.push(JSON.parse(options.body).content);
    return new Response(null,{status:204});
  }
  if (url.includes("/jobs?")) {
    if (jobs === null) throw Error("Simulated outage");
    const snapshot = jobs;
    if (nextJobs) { jobs = nextJobs; nextJobs = undefined; }
    return Response.json({jobs:snapshot,total_count:snapshot.length});
  }
  if (!url.startsWith("https://api.github.com/")) throw Error("Unexpected network");
  if (url.includes("/contents/monitor_channel_health.json")) {
    reads++;
    if (options.headers.Authorization) return new Response(null,{status:403});
    if (heartbeat === "down") throw Error("Simulated outage");
    return Response.json(heartbeat);
  }
  if (url.endsWith("/dispatches")) {
    assert.deepEqual(JSON.parse(options.body),{ref:"main"});
    dispatches++;
    return new Response(null,{status:204});
  }
  if (nextRuns) {
    const snapshot = runs;
    runs = nextRuns;
    nextRuns = undefined;
    return Response.json({workflow_runs:snapshot});
  }
  return Response.json({workflow_runs:runs});
};
const lock = new WatchdogLock({storage},env);
const invoke = async () => (await lock.fetch(new Request("https://internal/check",{method:"POST"}))).json();
const results = await Promise.all(Array.from({length:8},invoke));
assert.equal(results.filter(x=>x.status==="LOCKED").length,7);
assert.equal(dispatches,1);
now+=300001;
assert.equal((await invoke()).status,"COOLDOWN");
assert.equal(dispatches,1);
now+=15*60000;
runs=[{id:1,event:"push",status:"in_progress",created_at:new Date(now-30*60000).toISOString()}];
assert.equal((await invoke()).status,"RUNNING");
assert.equal(dispatches,1);
const minute = 60000;
const run = (age, id=2, status="completed", conclusion="success") => ({
  id,run_attempt:1,event:"workflow_dispatch",status,conclusion,
  created_at:new Date(now-age*minute).toISOString(),
  updated_at:new Date(now-(age-1)*minute).toISOString()
});
// Slightly early next tick must not be lost to the lease.
now+=299900;
runs=[run(10)];
heartbeat={run_id:"2",run_attempt:"1",confirmed:67,planned:67,started_at:now/1000-590,
           timestamp:Math.floor(now/1000)-550,retry_dates:[]};
heartbeat.started_at = Math.floor(heartbeat.started_at);
reads=0;
assert.equal((await invoke()).status,"HEALTHY");
assert.equal(reads,2);
assert.equal(dispatches,1);
now+=300000;
const cadence=await invoke();
assert.equal(cadence.reason,"cadence");
assert.equal(dispatches,2);
runs=[run(0,3)];
now+=10*minute;
const fresh=()=>({run_id:String(runs[0].id),run_attempt:"1",confirmed:66,planned:67,
                  retry_dates:["2027-02-22"],timestamp:Math.floor(now/1000)-550});
heartbeat=fresh();
assert.equal((await invoke()).reason,"coverage_gap");
assert.equal(dispatches,3);
// Consecutive partial jobs cannot cause a ten-minute loop.
now+=10*minute;
runs=[run(10,4)];
heartbeat=fresh();
assert.equal((await invoke()).status,"PARTIAL");
assert.equal(dispatches,3);
now+=5*minute;
assert.equal((await invoke()).reason,"cadence");
assert.equal(dispatches,4);
now+=20*minute;
for (const bad of [{run_id:"1"},{run_attempt:"2"},{timestamp:0},{confirmed:67},
                   {retry_dates:[]},{retry_dates:["invalid"]},{timestamp:now/1000+9999},"down"]) {
  now+=10*minute;
  runs=[run(10,5)];
  heartbeat=bad==="down"?bad:{...fresh(),...bad};
  const result = await invoke();
  const expected = bad.confirmed===67 ? "HEALTHY" : bad.retry_dates ? "PARTIAL" : "UNKNOWN";
  assert.equal(result.status,expected);
  assert.equal(dispatches,4);
}
now+=10*minute;
runs=[run(10,6)];
heartbeat=fresh();
nextRuns=[run(0,7,"queued",null),...runs];
assert.equal((await invoke()).status,"RUNNING_OR_NEW_RUN");
assert.equal(dispatches,4);
now+=5*minute;
assert.equal((await invoke()).status,"QUEUE_DELAY");
assert.equal(dispatches,4);
now+=10*minute;
runs=[run(10,8,"completed","failure")];
assert.equal((await invoke()).reason,"failed_workflow");
assert.equal(dispatches,5);
for(const time of ["2026-12-07T16:00:00Z","2026-12-29T01:00:00Z","2027-01-03T14:45:00Z"]){
  now=Date.parse(time);
  assert.equal((await invoke()).status,"PAUSED");
}
now=Date.parse("2027-01-03T23:00:00Z");
assert.equal((await invoke()).status,"MORNING_CHECK");
assert.equal(dispatches,5);
console.log("OFFLINE WATCHDOG LEASE, CADENCE, COVERAGE AND RECOVERY PASSED");

env.DISCORD_WEBHOOK_URL = "https://offline.invalid/discord";
const queued = [{name:"monitor",status:"queued",steps:[]},
  {name:"test_discord",status:"completed",conclusion:"skipped",started_at:"2026-12-20T23:35:26Z"}];
const working = () => [{name:"monitor",status:"in_progress",steps:[
  {name:"Monitor available courts (read only)",status:"in_progress",started_at:new Date(now-30000).toISOString()}
]}];
function delayed() {
  lease=0;
  now=Date.parse("2026-12-20T23:45:25Z");
  state.set("state-public",JSON.stringify({lastDispatch:now-10*minute}));
  runs=[run(10,50695532652,"queued",null),run(25,50693994313)];
  jobs=queued;
  heartbeat={run_id:String(runs[1].id),run_attempt:"1",planned:64,confirmed:64,retry_dates:[],
    started_at:Date.parse("2026-12-20T23:21:00Z")/1000,timestamp:Date.parse("2026-12-20T23:22:26Z")/1000};
  runs[1].updated_at="2026-12-20T23:22:30Z";
  notices.length=0;
}
delayed();
now-=5*minute;
assert.equal((await invoke()).status,"QUEUE_DELAY");
assert.equal(notices.length,0);
now+=5*minute;
const rescue = await invoke();
assert.equal(rescue.reason,"queue_delay");
assert.equal(rescue.scanAge,24);
assert.equal(dispatches,6);
assert.equal(notices.length,1);
assert.match(notices[0],/实际扫描已 24 分钟/);
now+=5*minute;
assert.equal((await invoke()).status,"QUEUE_DELAY");
assert.equal(dispatches,6);
assert.equal(notices.length,1);
now+=30*minute;
assert.equal((await invoke()).status,"QUEUE_DELAY");
assert.equal(dispatches,6);

for (const condition of ["pending","manual","multiple","unknown","runner","started","race","replaced","bad-beat","waiting"]) {
  delayed();
  if (condition==="pending" || condition==="waiting") runs[0].status=condition;
  if (condition==="manual") state.clear();
  if (condition==="multiple") runs.unshift(run(1,9,"queued",null));
  if (condition==="unknown") jobs=null;
  if (condition==="runner") jobs=[{name:"monitor",runner_id:101,status:"queued"}];
  if (condition==="started") jobs=working();
  if (condition==="race") nextJobs=working();
  if (condition==="replaced") nextRuns=[run(0,9,"queued",null),...runs];
  if (condition==="bad-beat") heartbeat.started_at=now/1000+1;
  const result=await invoke();
  assert.equal(dispatches,6,condition);
  if (condition==="started") {
    assert.equal(result.scanAge,0);
    assert.equal(notices.length,0);
  }
  if (condition==="race" || condition==="replaced") assert.equal(result.status,"RUNNING_OR_NEW_RUN");
}
// A later scheduled scan completed while an older dispatch was still waiting.
delayed();
runs.unshift(run(3,11));
heartbeat={...heartbeat,run_id:"11",started_at:now/1000-170,timestamp:now/1000-125};
assert.equal((await invoke()).scanAge,2);
assert.equal(notices.length,0);
assert.equal(dispatches,6);
// A 40-minute queue followed by a one-minute scan must not cause a second scan.
delayed();
runs=[run(42,12)];
runs[0].updated_at=new Date(now-minute).toISOString();
heartbeat={...heartbeat,run_id:"12",started_at:now/1000-120,timestamp:now/1000-65};
assert.equal((await invoke()).status,"HEALTHY");
assert.equal(dispatches,6);
now+=5*minute;
heartbeat.slot_audit={report_sent:false};
assert.equal((await invoke()).status,"CRITICAL");
assert.equal(dispatches,6);
delayed();
heartbeat.mobile_pause_until=now/1000+1000;
assert.equal((await invoke()).reason,"service_retry_after");
assert.equal(dispatches,6);
assert.equal(notices.length,0);
console.log("OFFLINE QUEUE DELAY, SCAN FRESHNESS AND SINGLE STANDBY PASSED");

// A scheduled job finished while the older Watchdog dispatch remained queued.
const secondQueue = () => {
  lease=0; notices.length=0; jobs=queued;
  now=Date.parse("2026-12-21T02:20:25Z");
  state.set("state-public",JSON.stringify({lastDispatch:now-30*minute}));
  runs=[{...run(23,50710875238),event:"schedule",created_at:"2026-12-21T01:57:18Z",updated_at:"2026-12-21T02:01:25Z"},
        run(30,50710107047,"queued",null)];
  heartbeat={run_id:String(runs[0].id),run_attempt:"1",planned:64,confirmed:64,retry_dates:[],
    started_at:Date.parse("2026-12-21T01:57:58Z")/1000,timestamp:Date.parse("2026-12-21T02:01:17Z")/1000};
};
secondQueue();
const overlap=await invoke();
assert.equal(overlap.reason,"queue_delay");
assert.equal(overlap.scanAge,22);
assert.equal(dispatches,7);
assert.equal(notices.length,1);
now+=5*minute;
assert.equal((await invoke()).status,"QUEUE_DELAY");
assert.equal(dispatches,7);
for (const condition of ["fresh","missing","another-job","race","manual"]) {
  secondQueue();
  if (condition==="fresh") now-=5*minute;
  if (condition==="missing") heartbeat=null;
  if (condition==="another-job") runs.unshift(run(1,10,"in_progress",null));
  if (condition==="race") nextJobs=working();
  if (condition==="manual") runs[0].event="workflow_dispatch";
  const result=await invoke();
  assert.equal(dispatches,7,condition);
  if (condition==="fresh") assert.equal(notices.length,0);
  if (condition==="race") assert.equal(result.status,"RUNNING_OR_NEW_RUN");
}
console.log("OFFLINE OUT-OF-ORDER SCHEDULE AND QUEUE RECOVERY PASSED");
