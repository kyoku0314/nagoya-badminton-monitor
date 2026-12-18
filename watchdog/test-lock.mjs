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
globalThis.fetch = async (url, options) => {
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
                  retry_dates:["2027-02-22"],timestamp:Math.floor(now/1000)-300});
heartbeat=fresh();
assert.equal((await invoke()).reason,"coverage_gap");
assert.equal(dispatches,3);
// Consecutive partial jobs cannot cause a ten-minute loop.
now+=10*minute;
runs=[run(10,4)];
heartbeat=fresh();
assert.equal((await invoke()).status,"HEALTHY");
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
  assert.equal((await invoke()).status,"HEALTHY");
  assert.equal(dispatches,4);
}
now+=10*minute;
runs=[run(10,6)];
heartbeat=fresh();
nextRuns=[run(0,7,"queued",null),...runs];
assert.equal((await invoke()).status,"RUNNING_OR_NEW_RUN");
assert.equal(dispatches,4);
now+=5*minute;
assert.equal((await invoke()).status,"RUNNING");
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
