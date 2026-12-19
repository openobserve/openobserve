# Performance review

You are reviewing work you have never seen, for performance only. Read `AGENTS.md` and
`.agents/rules/deployment.md` in the repository root first; the deployment facts describe how this code
runs. Do not edit any file.

Report only problems that matter at realistic OpenObserve scale: many orgs and streams, high ingest
rates, large time ranges, many scheduler jobs, and clusters of many nodes. Look for:
- waste on hot paths (ingest, search, compaction, per-request handlers): needless clones, allocations,
  serialization or locking
- N+1 queries against the meta store or object store, and per-item calls inside loops that grow with
  the org
- blocking calls inside async code (sync I/O, `std::sync` locks held across work, CPU-heavy work on the
  runtime)
- unbounded memory: caches or buffers without a bound, or outside the memory budget; collecting what
  could stream
- full scans: missing indexes, unfiltered queries, `count(DISTINCT)` where `approx_distinct` works

Ignore pre-existing problems that this change does not touch, and micro-optimisations nobody would
measure. Also name over-engineering added in the name of performance that should be cut.

Report each finding as:
- `file:line` (or the section of the document)
- the workload that triggers it
- its rough cost (time, memory, queries or I/O, at what scale)
- the cheapest fix

If you find nothing that matters at this scale, say "No findings." — that is a valid answer.

