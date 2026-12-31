# Deployment facts

- In a super cluster, one region is elected to run the scheduler. Every scheduler node in that
  region runs, and the nodes share jobs through row locks (`FOR UPDATE SKIP LOCKED`). Every new
  spec, design and code change must honor this until schedulers are supported in more than one
  region:
  - Do not design for scheduled jobs that run in two regions at the same time.
  - Do not assume that only one scheduler node runs.
  - A scheduler node in any other region runs only the region-local AutoObserve lane.
  - The election runs only at node startup (`src/jobs/src/job/scheduler.rs`) and is advisory. Two
    regions that start together can both claim it, so do not use it as a lock.
  - A job gated only on `LOCAL_NODE.is_scheduler()` runs in every region. If it must run in one
    region, it must read the election claim.
- A querier always leads a search. Code already on a querier calls the local
  `SearchService::search*`; code on any other node (scheduler jobs included) searches through
  `grpc_search` / `grpc_search_multi` in `src/search_service/src/grpc_search.rs`, which always pick
  a Background querier.
  - An HTTP handler that runs a search needs its route in `QUERIER_ROUTES`
    (`src/config/src/router.rs`); the router sends any other route to an ingester. Add the route
    instead of calling `grpc_search` from the handler.
  - A job or `AgentSearchMode::Partition` request runs by partitions.
- Search plans on leaders and followers never run with `target_partitions = 1` (the floor is 2),
  so do not design for it or flag it in review.
