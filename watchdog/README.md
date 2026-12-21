# Public monitor watchdog

The Cloudflare Worker in this directory watches `kyoku0314/nagoya-badminton-monitor-public` on `main`. It dispatches only `monitor.yml` with its default read-only inputs. Keep the public workflow's 15-minute schedule enabled. The Worker checks every five minutes, so a check or a GitHub job may still start late.

## Recovery policy

- Checks pause outside 08:00–24:00 JST and from December 29 through January 3 inclusive. The 08:00 check leaves room for the scheduled 08:02 job.
- Target 15 minutes between dispatches. Use the actual scan start from the public monitor and the active job's read-only step to distinguish scanning from runner setup. A late start shifts the next dispatch to limit duplicate queries.
- Flag a queue delay after five minutes. Alert after 20 minutes without a scan start during operating hours. Repeat gap alerts at most once every 30 minutes. An overnight gap starts counting at 08:00 JST.
- Allow one standby for a single stuck Watchdog dispatch only if the previous start is verified, both checks show no assigned runner, and the run ID and attempt remain unchanged. Never cancel a run. A pending workflow, active runner, second job in progress, changed run, or unverified status blocks the standby. The existing concurrency group serializes jobs. A delayed checkout skips a newer complete, delivered scan less than five minutes old.
- An explicit mobile service hold suspends Watchdog dispatches until expiry. The public monitor rechecks outstanding dates at the following opportunity.
- After a failed run or one with retryable gaps, the next scan can start around minute 10. Require at least two minutes since completion and allow at most one accelerated dispatch per 30 minutes.
- For accelerated recovery, accept coverage data only from a fresh monitor_channel_health.json matching the latest run ID and attempt. The prior validated scan can still establish elapsed time while another job is waiting. An absent or invalid file leaves ordinary recovery in place. Dates explicitly outside the query range do not trigger acceleration.
- The public monitor prioritizes missing dates and still scans the full offered window. This Worker never contacts the reservation site.
- A four-minute Durable Object lease suppresses concurrent checks while allowing the following five-minute tick. Persist dispatch cooldowns in KV before sending a request. Routine on-time dispatches rely on the monitor's own Discord report.

## Operations

Run `node watchdog/test-lock.mjs` from the repository root for the isolated regression. It uses simulated time, GitHub and KV and makes no real dispatches.

Use the existing Workers Builds configuration targeting this directory and `wrangler.jsonc`. Keep the existing WATCHDOG_STATE and WATCHDOG_LOCK bindings, migrations, cron and secrets. The GitHub token needs Actions read/write on the public monitor repository. Reading the public status file also works without repository contents permission. Never commit tokens or webhook URLs.

Check the Workers Builds result and the public monitor's Actions runs after changes. The read-only /health response checks API connectivity. Only completed scan records can establish actual coverage and cadence.
