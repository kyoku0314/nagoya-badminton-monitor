# Public monitor watchdog

The Cloudflare Worker in this directory watches `kyoku0314/nagoya-badminton-monitor-public` on `main`. It dispatches only `monitor.yml` with its default read-only inputs. Keep the public workflow's 15-minute schedule enabled. The Worker checks every five minutes, so a check or a GitHub job may still start late.

## Recovery policy

- Checks pause outside 08:00–24:00 JST and from December 29 through January 3 inclusive. The 08:00 check leaves room for the scheduled 08:02 job.
- Aim for a 15-minute interval between starts. Allow 30 seconds of scheduler jitter. A running or queued job prevents recovery. Recheck the latest run ID and attempt before dispatch.
- After a failed run or a successful run with retryable gaps, the next scan can start around minute 10. Require at least two minutes since completion and allow at most one accelerated dispatch per 30 minutes.
- For successful jobs, accept only fresh monitor_channel_health.json data matching the latest run ID and attempt. An absent or invalid file leaves ordinary recovery in place. Dates explicitly outside the query range do not trigger acceleration.
- The public monitor prioritizes missing dates and still scans the full offered window. This Worker never contacts the reservation site.
- A four-minute Durable Object lease suppresses concurrent checks while allowing the following five-minute tick. Persist dispatch cooldowns in KV before sending a request. Routine on-time dispatches rely on the monitor's own Discord report.

## Operations

Run `node watchdog/test-lock.mjs` from the repository root for the isolated regression. It uses simulated time, GitHub and KV and makes no real dispatches.

Use the existing Workers Builds configuration targeting this directory and `wrangler.jsonc`. Keep the existing WATCHDOG_STATE and WATCHDOG_LOCK bindings, migrations, cron and secrets. The GitHub token needs Actions read/write on the public monitor repository. Reading the public status file also works without repository contents permission. Never commit tokens or webhook URLs.

Check the Workers Builds result and the public monitor's Actions runs after changes. The read-only /health response checks API connectivity. Only completed scan records can establish actual coverage and cadence.
