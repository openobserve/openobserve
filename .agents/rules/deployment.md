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
- A job that repeats and must run on one node at a time selects its node with
  `infra::cluster::job_owner` (`src/infra/src/cluster/job_owner.rs`). Consider it first; another
  mechanism needs a reason in the PR.
  - Each tick calls `take_ownership(key)` and stops on `None`: another live node owns the job. After
    the work it calls `update_offset(key, from, to)`, which fails if this node lost the job. A job
    that must not run twice in one interval stores the time of its run before the work.
  - A new owner repeats the work after the last stored offset, so the work must accept a repeat.
  - Do not hold a `dist_lock` while the job works; it is for one-time tasks and short critical
    sections. Do not write another copy of the `<offset>;<node uuid>` logic.
  - `is_alert_manager_leader` keeps no record, so two nodes can lead at once. It fits only a cleanup
    that is safe to run twice.
  - The record covers one region. A job that must run in one region also reads the election claim.
  - It is not for work that nodes share: rows use `FOR UPDATE SKIP LOCKED`, and the compactor splits
    streams by consistent hash.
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
