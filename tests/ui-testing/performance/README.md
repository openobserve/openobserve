# UI performance check

`perf_guard` in `.github/workflows/playwright.yml` runs on every PR that changes the web
build. It opens the UI of `main` and the UI of the PR in the same browser, on the same
machine, against the same server and data, and reports what got slower. There are no
stored limits to maintain: the comparison is always with the commit the PR merges onto.

## What it checks

| Check | Measures |
|---|---|
| Open login, login in German, home, logs, a dashboard | files and KB downloaded, API calls, time until the main content shows, CPU time |
| Scroll a 5,000 row table | rows drawn, CPU time |
| Scroll a 24 chart dashboard | API calls, CPU time |
| Revisit logs, dashboards, traces, alerts, streams | DOM nodes, listeners and memory left behind by each visit |
| Auto refresh, tab in front and tab hidden | searches sent |

Page loads use a slowed network (10 Mbps, 40 ms). CPU time is the page's own main-thread
time, so a busy runner does not count as a slow page.

## When it is red

The job summary lists what got slower, by how much, and every other number. The limits
are in `METRICS` in `compare.js`; a value must pass both the fixed and the percentage
limit. Anything that looks slower or faster is measured again before it counts.

If the slowdown is on purpose, add the `ui-perf-ok` label and re-run the job.

The job is red but does not block a merge (`continue-on-error`). To make it block, remove
that line and add `perf_guard` to `playwright_summary` the way `entry_guard` is.

## Run it locally

Build both versions of `web/` and start any OpenObserve server, then:

```bash
cd tests/ui-testing
npm ci && npx playwright install chromium   # the browser version CI uses
ZO_BASE_URL=http://localhost:5080 ORGNAME=default \
ZO_ROOT_USER_EMAIL=... ZO_ROOT_USER_PASSWORD=... \
node performance/run.js <main dist> <your dist>
```

It creates one log stream and three dashboards and deletes them at the end. Start the
server with `ZO_MIN_AUTO_REFRESH_INTERVAL=5`, or the auto refresh check stops the run.
Pass the same build twice to see how much the numbers vary on your machine.

## Add a check

Add an entry to `timedChecks` or `countedChecks` in `checks.js`. Return metrics that exist
in `METRICS`, or add one there with its limits.
