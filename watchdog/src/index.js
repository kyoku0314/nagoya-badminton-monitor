const OWNER = "kyoku0314";
const REPO = "nagoya-badminton-monitor-public";
const WORKFLOW = "monitor.yml";
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const headers = token => ({
  "Accept": "application/vnd.github+json",
  "Authorization": `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "nagoya-badminton-watchdog"
});
async function github(path, env, options = {}) {
  const res = await fetch(API + path, { ...options, headers: { ...headers(env.GITHUB_TOKEN), ...(options.headers || {}) } });
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0,180)}`);
  return res.status === 204 ? null : res.json();
}
async function notify(env, message) {
  if (!env.DISCORD_WEBHOOK_URL) return;
  const res = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: message, allowed_mentions: { parse: [] } })
  });
  if (!res.ok) throw new Error(`Discord HTTP ${res.status}`);
}

// Official reservation service operates 08:00-24:00 Japan time.
// Do not treat its overnight and year-end closures as monitoring failures.
function monitoringWindow(timestamp = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(timestamp));
  const get = type => Number(parts.find(p => p.type === type).value);
  const month = get("month"), day = get("day");
  const hour = get("hour"), minute = get("minute");
  if ((month === 12 && day >= 29) || (month === 1 && day <= 3))
    return { enabled: false, reason: "official_holiday" };
  if (hour < 8) return { enabled: false, reason: "night_rest" };

  return { enabled: true, reason: "business_hours" };
}

async function oneTimeSelfTest(env) {
  const key = "selftest-2026-11-12-v1";
  const state = JSON.parse(await env.WATCHDOG_STATE.get(key) || "{}");
  if (state.completed) return;
  // An extra normal workflow run tests the actual dispatch permission.
  if (!state.dispatched) {
    await github(`/actions/workflows/${WORKFLOW}/dispatches`, env, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main" })
    });
    await env.WATCHDOG_STATE.put(key, JSON.stringify({ dispatched: true, completed: false }));
    console.info("SELFTEST_DISPATCH_OK");
  }
  await notify(env, "🧪 外部守护自检：GitHub Actions 补跑请求成功，Discord 通知通道正常。此消息为一次性测试。");
  await env.WATCHDOG_STATE.put(key, JSON.stringify({ dispatched: true, completed: true }));
  console.info("SELFTEST_DISCORD_OK");
}
const MINUTE = 60000;
// Allow a small amount of jitter around a five-minute Worker tick.
const CADENCE = 15 * MINUTE - 30000;
const EARLY_RETRY = 10 * MINUTE - 30000;
const RECOVERY_LIMIT = 30 * MINUTE;

const QUEUE_LIMIT = 5 * MINUTE;
const SCAN_LIMIT = 20 * MINUTE;
const RUNS = `/actions/workflows/${WORKFLOW}/runs?per_page=20&branch=main`;
const isActive = r => r.status !== "completed";
const sameRun = (a, b) => a?.id === b?.id && a?.run_attempt === b?.run_attempt;

async function readScan(runs, env, now) {
  // During a queue delay the last real scan belongs to an earlier run.
  // Only an exact match to the latest attempt may accelerate a partial scan.
  try {
    const url = API + "/contents/monitor_channel_health.json?ref=main";
    const opts = {headers: {...headers(env.GITHUB_TOKEN), Accept: "application/vnd.github.raw+json"}};
    let response = await fetch(url, opts);
    if ([403, 404].includes(response.status)) {
      delete opts.headers.Authorization;
      response = await fetch(url, opts);
    }
    if (!response.ok) throw new Error("HTTP " + response.status);
    const h = await response.json();
    const run = runs.find(r => h?.run_id === String(r.id) && h.run_attempt === String(r.run_attempt));
    if (!run || !Number.isSafeInteger(run.run_attempt) || !Number.isSafeInteger(h.timestamp)
        || !Number.isSafeInteger(h.planned) || h.planned < 1 || h.planned > 93
        || !Number.isSafeInteger(h.confirmed) || h.confirmed < 0 || h.confirmed > h.planned) return null;
    const end = h.timestamp * 1000, created = Date.parse(run.created_at);
    // Older reports without a start time can supply retry hints only.
    const start = h.started_at == null ? null : h.started_at * 1000;
    if (!Number.isFinite(created) || end < created - 5000 || end > now
        || (start !== null && (!Number.isSafeInteger(h.started_at) || start < created - 5000 || start > end))
        || (run.status === "completed" && end > Date.parse(run.updated_at) + 5000)) return null;
    const retry = h.retry_dates;
    const gaps = Array.isArray(retry) && retry.length > 0 && retry.length <= h.planned - h.confirmed
      && new Set(retry).size === retry.length
      && retry.every(d => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d));
    const critical = h.slot_audit?.report_sent === false || h.confirmed * 2 < h.planned;
    const status = critical ? "CRITICAL" :
      h.confirmed < h.planned || h.unavailable_month_count > 0 ? "PARTIAL" : "HEALTHY";
    const hold = Number.isSafeInteger(h.mobile_pause_until) ? h.mobile_pause_until * 1000 : 0;
    return {run, start, end, status, gaps, hold, delivered: h.slot_audit?.report_sent};
  } catch (error) {
    console.warn("COVERAGE_UNAVAILABLE", error.name);
    return null;
  }
}

async function inspectJob(run, env, now) {
  // A workflow can show in_progress for a long time before a runner starts.
  // Never assume an unobservable job is safe to supplement.
  try {
    const data = await github(`/actions/runs/${run.id}/jobs?filter=latest&per_page=10`, env);
    if (!Array.isArray(data.jobs) || data.total_count > data.jobs.length) return {phase:"UNKNOWN"};
    const jobs = data.jobs.filter(j => j.conclusion !== "skipped");
    const job = jobs.find(j => j.name === "monitor");
    const step = job?.steps?.find(s => s.name === "Monitor available courts (read only)");
    const start = Date.parse(step?.started_at);
    if (["in_progress","completed"].includes(step?.status) && step.conclusion !== "skipped"
        && start >= Date.parse(run.created_at) - 5000 && start <= now) return {phase:"SCANNING", start};
    if (job?.status === "in_progress" || job?.started_at) return {phase:"STARTING"};
    if (["queued","requested","in_progress"].includes(run.status)
        && (job?.status === "queued" || (!data.jobs.length && run.status === "queued"))
        && !jobs.some(j => j.status === "in_progress" || j.started_at || j.runner_id))
      return {phase:"QUEUED"};
  } catch (error) {
    console.warn("JOB_STATUS_UNAVAILABLE", error.name);
  }
  return {phase:"UNKNOWN"};
}

async function check(env) {
  if (!env.GITHUB_TOKEN || !env.WATCHDOG_STATE) throw new Error("Missing GITHUB_TOKEN or WATCHDOG_STATE binding");
  const now = Date.now();
  const window = monitoringWindow(now);
  if (!window.enabled) return {status:"PAUSED", reason:window.reason};
  const open = Math.floor((now + 9 * 3600000) / 86400000) * 86400000 - 3600000; // 08:00 JST
  if (now < open + 5 * MINUTE) return {status:"MORNING_CHECK"};
  const data = await github(RUNS, env);
  const runs = data.workflow_runs.filter(r => ["schedule", "workflow_dispatch", "push"].includes(r.event));
  const latest = runs[0];
  const active = data.workflow_runs.filter(isActive);
  const state = JSON.parse(await env.WATCHDOG_STATE.get("state-public") || "{}");
  const scan = runs.length ? await readScan(runs, env, now) : null;
  if (scan?.hold > now) return {status:"PAUSED", reason:"service_retry_after", until:scan.hold};
  const matched = scan && sameRun(scan.run, latest);
  const current = matched && now - scan.end <= SCAN_LIMIT;
  const lastDispatch = state.lastDispatch || 0;
  const created = latest ? Date.parse(latest.created_at) : 0;
  const age = latest ? Math.floor((now - created) / MINUTE) : null;
  const waiting = active.find(r => now - Date.parse(r.created_at) >= QUEUE_LIMIT);
  const visible = waiting || active[0];
  const job = visible ? await inspectJob(visible,env,now) : null;
  const queueDelay = waiting && (job.phase === "QUEUED" ||
    (job.phase === "UNKNOWN" && ["queued","pending","waiting","requested"].includes(waiting.status)));
  const lastScan = Math.max(scan?.start || 0, job?.start || 0);
  const since = Math.max(lastScan, open);
  const overdue = now - since >= SCAN_LIMIT && (lastScan > 0 || !!waiting || !latest || now - created >= SCAN_LIMIT);
  const scanAge = lastScan >= open ? Math.floor((now - lastScan) / MINUTE) : null;
  const health = current ? scan.status : "UNKNOWN";
  const failed = latest?.status === "completed" && latest.conclusion === "failure";
  // Preserve the 15-minute dispatch rhythm but do not immediately dispatch
  // again after a late start. Leave time for the runner's normal setup.
  const baseline = Math.max(created, (scan?.start || 0) - MINUTE);
  const stale = !latest || now - baseline >= CADENCE;
  const canAccelerate = !active.length && !stale && latest?.status === "completed"
    && now - baseline >= EARLY_RETRY && now - lastDispatch >= EARLY_RETRY
    && now - (state.lastAccelerated || 0) >= RECOVERY_LIMIT
    && now - Date.parse(latest.updated_at) >= 2 * MINUTE;
  const accelerate = canAccelerate && (failed || (current && (scan.gaps || scan.delivered === false)));
  const cooldown = now - lastDispatch < (accelerate ? EARLY_RETRY : CADENCE);
  const queueKey = waiting && `${waiting.id}/${waiting.run_attempt}`;
  // One standby for our own stalled dispatch, only when both reads prove
  // that no runner has picked it up. Never cancel or replace a pending job.
  // GitHub may start a later schedule first. In that case require the
  // completed schedule's own receipt and measure the gap from that scan.
  const queuedAt = Date.parse(waiting?.created_at);
  const knownOrder = scan?.start && (sameRun(waiting,latest) ? lastScan < queuedAt :
    matched && latest.status === "completed" && latest.event === "schedule" && scan.start > queuedAt);
  const standby = overdue && queueDelay && active.length === 1 && knownOrder
    && waiting.event === "workflow_dispatch" && Math.abs(queuedAt - lastDispatch) <= MINUTE
    && job.phase === "QUEUED" && state.lastStandbyKey !== queueKey
    && now - (state.lastStandby || 0) >= RECOVERY_LIMIT
    && now - (state.lastAccelerated || 0) >= RECOVERY_LIMIT;
  const alert = overdue && now - (state.lastGapAlert || 0) >= RECOVERY_LIMIT;
  const gapText = lastScan >= open ? `距上次实际扫描已 ${scanAge} 分钟` : "今天尚未确认有效的扫描开始时间";
  const reasonText = queueDelay ? `，任务已排队 ${Math.floor((now - Date.parse(waiting.created_at)) / MINUTE)} 分钟` : "";
  const metrics = {age, scanAge, health, queueDelay:!!queueDelay, phase:job?.phase || null};
  if ((!active.length && (stale || accelerate) && !cooldown) || standby) {
    const next = (await github(RUNS, env)).workflow_runs;
    const busy = next.filter(isActive);
    if (!sameRun(next[0],latest) || (standby
        ? busy.length !== 1 || !sameRun(busy[0],waiting) || busy[0].status !== waiting.status
          || (await inspectJob(busy[0],env,now)).phase !== "QUEUED"
        : busy.length !== 0)) {
      return { status:"RUNNING_OR_NEW_RUN", ...metrics };
    }
    const dispatched = {
      ...state, lastDispatch: now, ...(accelerate ? {lastAccelerated:now} : {}),
      ...(standby ? {lastStandby:now, lastStandbyKey:queueKey} : {})
    };
    await env.WATCHDOG_STATE.put("state-public", JSON.stringify(dispatched));
    await github(`/actions/workflows/${WORKFLOW}/dispatches`, env, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({ref:"main"})
    });
    const reason = standby ? "queue_delay" : accelerate && current && scan.gaps ? "coverage_gap" :
      failed ? "failed_workflow" : accelerate ? "delivery_failure" : "cadence";
    if (alert || standby) {
      await notify(env, `⚠️ 羽毛球监控延迟，${gapText}${reasonText}。已请求一次补跑，保留串行保护。`);
      await env.WATCHDOG_STATE.put("state-public", JSON.stringify({...dispatched,lastGapAlert:now}));
    } else if (failed && !(current && scan.gaps && scan.delivered)) {
      await notify(env, "🔄 羽毛球监控上轮失败，已请求补跑。");
    }
    return {status:"dispatched", reason, ...metrics};
  }
  if (alert) {
    await notify(env, `⚠️ 羽毛球监控延迟，${gapText}${reasonText}。请留意查询空档。`);
    await env.WATCHDOG_STATE.put("state-public", JSON.stringify({...state,lastGapAlert:now}));
  } else if (failed && !(current && scan.gaps && scan.delivered)
      && now - (state.lastAlert || 0) > 60 * MINUTE) {
    await notify(env, "⚠️ 羽毛球监控上轮失败，等待补跑。请检查 GitHub Actions。");
    await env.WATCHDOG_STATE.put("state-public", JSON.stringify({...state,lastAlert:now}));
  }
  const status = queueDelay ? "QUEUE_DELAY" : active.length ? "RUNNING" : failed && health !== "PARTIAL"
    ? "CRITICAL" : stale ? "COOLDOWN" : current ? health : "UNKNOWN";
  return {status, ...metrics};
}
// Serialize scheduled checks through one durable instance.
export class WatchdogLock {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }
  async fetch(request) {
    if (request.method !== "POST") return new Response("Method not allowed", {status:405});
    const acquired = await this.ctx.storage.transaction(async tx => {
      const until = await tx.get("leaseUntil") || 0;
      if (until > Date.now()) return false;
      // A full five-minute lease can suppress the next scheduled tick
      // when the previous invocation started a few seconds late.
      await tx.put("leaseUntil", Date.now() + 4 * MINUTE);
      return true;
    });
    if (!acquired) {
      console.info("LOCKED");
      return Response.json({status:"LOCKED"});
    }
    console.info("LOCK_ACQUIRED");
    // Keep the lease until expiry even if dispatch outcome is ambiguous.
    const result = await check(this.env);
    console.info("LOCK_CHECK_RESULT", JSON.stringify(result));
    return Response.json(result);
  }
}
export default {
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const window = monitoringWindow();
      if (!window.enabled) {
        console.info("PAUSED", window.reason);
        return { status: "PAUSED", reason: window.reason };
      }
      if (!env.WATCHDOG_LOCK) throw new Error("Missing WATCHDOG_LOCK binding");
      const stub = env.WATCHDOG_LOCK.get(env.WATCHDOG_LOCK.idFromName("public-monitor"));
      const response = await stub.fetch("https://internal/check", {method:"POST"});
      if (!response.ok) throw new Error("Watchdog lock check failed");
      return response.json();
    })().catch(async err => {
      console.error("ERROR", String(err.message));
      await notify(env, `🚨 外部守护检查失败：${String(err.message).slice(0,250)}`).catch(console.error);
      throw err;
    }));
  },
  async fetch(request, env) {
    // A public read-only diagnostic never dispatches or exposes credentials.
    const url = new URL(request.url);
    if (url.pathname !== "/health") return new Response("Nagoya badminton watchdog", { status: 200 });
    try {
      if (!env.GITHUB_TOKEN || !env.WATCHDOG_STATE) throw new Error("Missing runtime configuration");
      const data = await github(`/actions/workflows/${WORKFLOW}/runs?per_page=1&branch=main`, env);
      const latest = data.workflow_runs?.[0];
      console.info("HEALTH_CHECK", JSON.stringify({ githubApi: "ok", hasRuns: !!latest }));
      const window = monitoringWindow();
      return Response.json({ watchdog: "online", repository: REPO, githubApi: "ok", hasRuns: !!latest, monitoring: window.enabled ? "active" : "paused", reason: window.reason });
    } catch (err) {
      console.error("ERROR", "health_check", String(err.message));
      return Response.json({ watchdog: "degraded", githubApi: "error" }, { status: 503 });
    }
  }
};
