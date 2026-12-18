// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! The reads behind an incident's anchors: firing labels, host liveness, addresses and host
//! services. A read that fails leaves its entities unknown.

use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{Arc, atomic::AtomicUsize},
    time::Duration,
};

use config::meta::{
    search::{AgentOptions, AgentSearchMode, Request, Response, SearchEventType},
    stream::StreamType,
};
use infra::table::alert_incidents::FiringEvidence;
use o2_enterprise::enterprise::alerts::{
    incident_map::{
        addresses::CallRow,
        layer::{AroundFacts, HostService, Liveness},
        reads::{
            AddressLists, Anchored, AroundReads, Columns, IncidentLabels, LIVE_SECS, Lookups,
            Query, READ_TIMEOUT_SECS, ReadScope, Reader, answers_of, around_facts, around_hosts,
            calls_of, charge, host_names_bytes, host_services_of, liveness_of, read_named,
            rows_room, run_stage, stage_within_caps, within,
        },
        stages::Drawn,
    },
    incident_membership::evidence::GroupFields,
};
use search_service::input::SearchInput;
use serde_json::Value;

use crate::traces::service_graph::v4::read::{M_HOST_LOAD, instant_fetched, q_host_reports};

/// Stage 5: the hosts the drawn services run on, then those hosts' liveness; the linker reads
/// nothing here, and `asked` are the hosts the anchor reads already looked up.
pub async fn read_around(scope: &ReadScope<'_>, drawn: &Drawn, asked: &[String]) -> AroundFacts {
    let present = infra::schema::exists(scope.org, StreamType::Metrics, M_HOST_LOAD);
    read_around_when(scope, drawn, asked, present).await
}

/// `host_load_present` is only awaited after the cheap guards, so the lookup runs when a scan
/// would.
async fn read_around_when(
    scope: &ReadScope<'_>,
    drawn: &Drawn,
    asked: &[String],
    host_load_present: impl Future<Output = bool>,
) -> AroundFacts {
    if scope.reader == Reader::Linker || !scope.allowed.host_metrics || drawn.names.is_empty() {
        return AroundFacts::default();
    }
    if !host_load_present.await {
        return AroundFacts::default();
    }
    let host_services = read_placement(scope, &Query::Around(&drawn.names)).await;
    let rows = host_services.as_deref().unwrap_or_default();
    let (hosts, hosts_cut) = around_hosts(rows, asked, &drawn.names);
    let liveness = read_liveness(scope, &hosts).await;
    around_facts(AroundReads {
        services_cut: drawn.cut,
        host_services,
        hosts_cut,
        liveness,
    })
}

/// Reads firing labels, then liveness, host services and calls together, then which addresses a
/// service answers on; `may_get` is whether the viewer may read firing labels.
pub async fn read_anchors<R, Fut>(
    scope: &ReadScope<'_>,
    incidents: &[IncidentLabels<'_>],
    (may_get, fields): (bool, &Arc<GroupFields>),
    firing_reader: R,
) -> Anchored
where
    R: FnOnce(Vec<String>) -> Fut,
    Fut: Future<Output = Result<FiringEvidence, String>>,
{
    let mut found = Anchored::default();
    read_named(
        scope,
        incidents,
        (may_get, fields),
        firing_reader,
        &mut found,
    )
    .await;
    let lookups = Lookups::of(&found, incidents, scope);
    let answering = async {
        let calls = read_calls(scope, &lookups.lists).await;
        let heard = lookups.heard(&calls);
        let answers = read_answers(scope, &heard.asked).await;
        (calls, answers, heard)
    };
    let (liveness, services, (calls, answers, heard)) = tokio::join!(
        read_liveness(scope, &lookups.hosts),
        read_host_services(scope, &lookups.hosts),
        answering
    );
    lookups.record(&mut found, ((liveness, services, calls, answers), heard));
    found
}

async fn read_liveness(
    scope: &ReadScope<'_>,
    hosts: &[String],
) -> Result<HashMap<String, Liveness>, String> {
    if hosts.is_empty() {
        return Ok(HashMap::new());
    }
    if !scope.allowed.host_metrics {
        return Err("the viewer may not read host metrics, or hosts are not licensed".to_string());
    }
    let end = scope.windows.health.1;
    let window_secs = (end - scope.windows.health.0) / 1_000_000;
    let (all_time, live) = (
        q_host_reports(hosts, window_secs)?,
        q_host_reports(hosts, LIVE_SECS)?,
    );
    let (reported, active) = tokio::join!(
        count_by_host(scope, &all_time, end),
        count_by_host(scope, &live, end)
    );
    let (reported, active) = (reported?, active?);
    Ok(liveness_of(reported, &active))
}

/// The hosts with at least one report for `query`; their names count against the budget.
async fn count_by_host(
    scope: &ReadScope<'_>,
    query: &str,
    at: i64,
) -> Result<HashSet<String>, String> {
    use config::meta::promql::value::LabelsExt;
    let kind = promql_service::search::CallerKind::Interactive;
    let read = instant_fetched(scope.org, query, (at, kind), READ_TIMEOUT_SECS);
    let fetched = within(read)
        .await
        .map_err(|e| format!("liveness not read: {e}"))?;
    if !fetched.warnings.is_empty() {
        return Err("liveness read incomplete".to_string());
    }
    let hosts: HashSet<String> = fetched
        .value
        .iter()
        .filter(|r| r.sample.value > 0.0)
        .map(|r| r.labels.get_value("host_name"))
        .collect();
    if !scope.budget.take(host_names_bytes(&hosts)) {
        return Err("liveness past the read budget".to_string());
    }
    Ok(hosts)
}

async fn read_calls(scope: &ReadScope<'_>, lists: &AddressLists) -> Result<Vec<CallRow>, String> {
    if lists.is_empty() && !lists.rds {
        return Ok(Vec::new());
    }
    calls_of(per_stream(scope, &Query::Calls(lists)).await?)
}

async fn read_answers(scope: &ReadScope<'_>, heard: &[String]) -> Result<HashSet<String>, String> {
    if heard.is_empty() {
        return Ok(HashSet::new());
    }
    Ok(answers_of(
        &per_stream(scope, &Query::Answers(heard)).await?,
    ))
}

async fn read_host_services(
    scope: &ReadScope<'_>,
    hosts: &[String],
) -> Result<Vec<HostService>, String> {
    if hosts.is_empty() {
        return Ok(Vec::new());
    }
    read_placement(scope, &Query::HostServices(hosts)).await
}

async fn read_placement(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
) -> Result<Vec<HostService>, String> {
    Ok(host_services_of(&per_stream(scope, query).await?))
}

/// One SQL per readable trace stream under one deadline; once the rows or the budget run out no
/// further stream starts, and the stage is incomplete.
async fn per_stream(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
) -> Result<Vec<(String, Value)>, String> {
    if !scope.allowed.traces {
        return Err("traces are not licensed".to_string());
    }
    let tally = scope.tally(query);
    let reads = scope
        .trace_streams
        .iter()
        .map(|stream| read_stream(scope, query, (stream, tally)))
        .collect();
    let deadline = Duration::from_secs(scope.reader.search_timeout_secs() as u64);
    let all = run_stage(reads, scope.limiter, deadline).await?;
    stage_within_caps(scope, tally)?;
    Ok(all)
}

async fn read_stream(
    scope: &ReadScope<'_>,
    query: &Query<'_>,
    (stream, tally): (&str, &AtomicUsize),
) -> Result<Vec<(String, Value)>, String> {
    let left = rows_room(scope, tally)?;
    let cols = columns_of(scope.org, stream).await?;
    let Some(sql) = query.sql(stream, &cols, left + 1) else {
        return Ok(Vec::new());
    };
    let window = (scope.windows.placement, left + 1);
    let hits = match scope.reader {
        Reader::Request => run_sql(scope.org, sql, window).await?,
        Reader::Linker => run_sql_on_querier(scope.org, sql, window).await?,
    };
    charge(scope, (stream, tally), (&hits, left))?;
    Ok(hits.into_iter().map(|h| (stream.to_string(), h)).collect())
}

async fn columns_of(org: &str, stream: &str) -> Result<Columns, String> {
    let schema = infra::schema::get(org, stream, StreamType::Traces)
        .await
        .map_err(|e| format!("schema of {stream} not read: {e}"))?;
    Ok(Columns::of(|name| schema.field_with_name(name).is_ok()))
}

/// Runs one SQL over a trace stream on this node's querier role; a partial answer is a failure.
async fn run_sql(
    org: &str,
    sql: String,
    window: ((i64, i64), usize),
) -> Result<Vec<Value>, String> {
    let input = sql_input(org, sql, window, Reader::Request);
    let response = search_service::search(input)
        .await
        .map_err(|e| format!("read failed: {e}"))?;
    complete_hits(response)
}

/// Runs one SQL on a Background querier, as a partitioned search that returns inline and ends
/// within the linker's timeout; a scheduler node has no querier of its own.
async fn run_sql_on_querier(
    org: &str,
    sql: String,
    window: ((i64, i64), usize),
) -> Result<Vec<Value>, String> {
    let input = sql_input(org, sql, window, Reader::Linker);
    let response = search_service::grpc_search::grpc_search(input)
        .await
        .and_then(|output| output.into_response())
        .map_err(|e| format!("read failed: {e}"))?;
    complete_hits(response)
}

fn sql_input(
    org: &str,
    sql: String,
    ((start, end), size): ((i64, i64), usize),
    reader: Reader,
) -> SearchInput {
    let mut req = Request::new(sql, start, end)
        .with_size(size as i64)
        .with_timeout(reader.search_timeout_secs())
        .with_search_type(SearchEventType::Other);
    if reader == Reader::Linker {
        req = req.with_agent_options(AgentOptions {
            mode: AgentSearchMode::Partition,
            ..Default::default()
        });
    }
    SearchInput::internal(config::ider::generate(), org, StreamType::Traces, req)
}

fn complete_hits(response: Response) -> Result<Vec<Value>, String> {
    if response.is_partial || !response.function_error.is_empty() {
        return Err("read incomplete".to_string());
    }
    Ok(response.hits)
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::alerts::incident_map::reads::{
        Allowed, Budget, Rows, STREAMS_IN_FLIGHT, Shared, Windows,
    };
    use tokio::sync::Semaphore;

    use super::*;

    async fn never_called(_: Vec<String>) -> Result<FiringEvidence, String> {
        panic!("the label reader must not be called")
    }

    #[tokio::test]
    async fn an_unlicensed_or_unreadable_stream_skips_its_read_with_a_note() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: None,
            reader: Reader::Request,
        };
        let values = serde_json::json!({"host": "vm1"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let found = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert_eq!(
            found.notes,
            [
                "infra:hosts_unreadable",
                "infra:host_services_partial",
                "infra:addresses_partial"
            ]
        );
        assert!(!found.facts.liveness_complete && !found.facts.calls_complete);
    }

    #[tokio::test]
    async fn the_label_reader_is_called_only_with_incident_get_and_its_labels_win_over_group_values()
     {
        use std::sync::Mutex;

        use infra::table::alert_incidents::{FiringLabels, IncidentFirings};
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::of((0, 1_000_000_000)),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: Some("i1"),
            reader: Reader::Request,
        };
        let values = serde_json::json!({"host": "from-group-values"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let hosts_of = |found: &Anchored| -> Vec<String> {
            found.facts.named["i1"]
                .iter()
                .filter_map(|n| n.host.as_ref().map(|h| h.name.clone()))
                .collect()
        };
        let without = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert_eq!(hosts_of(&without), ["from-group-values"]);
        assert!(without.services.is_empty());
        assert!(!without.notes.iter().any(|n| n.contains("firing_labels")));
        let asked: Mutex<Option<Vec<String>>> = Mutex::new(None);
        let reader = |ids: Vec<String>| {
            *asked.lock().unwrap() = Some(ids);
            async {
                Ok(FiringEvidence {
                    read: HashMap::from([(
                        "i1".to_string(),
                        IncidentFirings {
                            sets: vec![FiringLabels {
                                incident_id: "i1".to_string(),
                                fired_at: 5,
                                labels: Some(r#"{"host_name":"from-labels"}"#.to_string()),
                            }],
                            total: 1,
                        },
                    )]),
                    ..Default::default()
                })
            }
        };
        let with = read_anchors(&scope, &incidents, (true, &fields), reader).await;
        assert_eq!(hosts_of(&with), ["from-labels"]);
        assert_eq!(asked.lock().unwrap().clone(), Some(vec!["i1".to_string()]));
    }

    #[test]
    fn the_linker_searches_by_partitions_within_thirty_seconds_and_the_request_does_not() {
        let window = ((1, 2), 10);
        let linker = sql_input("acme", "SELECT 1".to_string(), window, Reader::Linker);
        let options = linker.req.agent_options.as_ref();
        assert_eq!(options.map(|o| o.mode), Some(AgentSearchMode::Partition));
        assert_eq!(linker.req.timeout, 30);
        assert_eq!(linker.req.search_type, Some(SearchEventType::Other));
        let request = sql_input("acme", "SELECT 1".to_string(), window, Reader::Request);
        assert!(request.req.agent_options.is_none());
        assert_eq!(request.req.timeout, 10);
        assert_eq!(request.req.search_type, Some(SearchEventType::Other));
    }

    #[tokio::test]
    async fn the_linker_reads_labels_and_addresses_but_no_hosts() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let notes_of = async |reader| {
            let scope = ReadScope {
                org: "acme",
                trace_streams: &streams,
                windows: Windows::of((0, 1_000_000_000)),
                allowed: Allowed {
                    traces: false,
                    host_metrics: false,
                    kubernetes: false,
                },
                budget: &budget,
                limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
                rows: &Rows::default(),
                subject: None,
                reader,
            };
            let values = serde_json::json!({"host": "vm1"});
            let incidents = [IncidentLabels {
                id: "i1",
                group_values: &values,
            }];
            let fields = Arc::new(GroupFields::new(
                &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
            ));
            read_anchors(&scope, &incidents, (false, &fields), never_called)
                .await
                .notes
        };
        let host_note = |notes: &[String]| notes.iter().any(|n| n.starts_with("infra:host"));
        assert!(host_note(&notes_of(Reader::Request).await));
        assert_eq!(notes_of(Reader::Linker).await, ["infra:addresses_partial"]);
    }

    fn around_scope<'a>(
        shared: &'a Shared,
        streams: &'a [String],
        (reader, allowed): (Reader, bool),
    ) -> ReadScope<'a> {
        around_scope_with(shared, streams, (reader, allowed, allowed))
    }

    fn around_scope_with<'a>(
        shared: &'a Shared,
        streams: &'a [String],
        (reader, traces, host_metrics): (Reader, bool, bool),
    ) -> ReadScope<'a> {
        ReadScope {
            org: "acme",
            trace_streams: streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces,
                host_metrics,
            kubernetes: false,
            },
            budget: &shared.budget,
            limiter: &shared.limiter,
            rows: &shared.rows,
            subject: None,
            reader,
        }
    }

    fn drawn(names: &[&str], cut: bool) -> Drawn {
        Drawn {
            names: names.iter().map(|n| n.to_string()).collect(),
            cut,
        }
    }

    #[tokio::test]
    async fn the_linker_runs_no_stage_5_read_even_with_everything_allowed() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Linker, true));
        let facts = read_around(&scope, &drawn(&["orders"], true), &["vm1".to_string()]).await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert!(facts.notes.is_empty());
        assert!(!shared.budget.is_spent());
    }

    #[tokio::test]
    async fn stage_5_without_host_metrics_runs_no_scan_and_adds_no_note() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, true, false));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            &[],
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert!(facts.notes.is_empty());
        let tally = scope.tally(&Query::Around(&[]));
        assert_eq!(tally.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn stage_5_without_a_host_load_stream_runs_no_scan_and_adds_no_note() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Request, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            &[],
            std::future::ready(false),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.notes.is_empty());
        let tally = scope.tally(&Query::Around(&[]));
        assert_eq!(tally.load(std::sync::atomic::Ordering::SeqCst), 0);
        assert!(!shared.budget.is_spent());
    }

    #[tokio::test]
    async fn the_host_load_lookup_waits_for_the_cheap_guards() {
        let asked = std::cell::Cell::new(false);
        let lookup = async {
            asked.set(true);
            true
        };
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Linker, true));
        read_around_when(&scope, &drawn(&["orders"], false), &[], lookup).await;
        assert!(!asked.get());
    }

    #[tokio::test]
    async fn stage_5_with_nothing_drawn_reads_nothing_and_says_nothing() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, false, true));
        let facts =
            read_around_when(&scope, &drawn(&[], false), &[], std::future::ready(true)).await;
        assert!(facts.host_services.is_empty() && facts.notes.is_empty());
    }

    #[tokio::test]
    async fn an_unlicensed_stage_5_leaves_its_hosts_unknown_with_notes_and_the_cut_is_noted() {
        let shared = Shared::default();
        let streams = vec!["default".to_string()];
        let scope = around_scope_with(&shared, &streams, (Reader::Request, false, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], true),
            &[],
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty() && facts.liveness.is_empty());
        assert_eq!(
            facts.notes,
            ["infra:services_cut", "infra:host_services_partial"]
        );
    }

    #[tokio::test]
    async fn stage_5_shares_the_requests_budget_so_a_spent_one_cuts_its_read_with_a_note() {
        let shared = Shared::default();
        assert!(!shared.budget.take(usize::MAX));
        let streams = vec!["default".to_string()];
        let scope = around_scope(&shared, &streams, (Reader::Request, true));
        let facts = read_around_when(
            &scope,
            &drawn(&["orders"], false),
            &[],
            std::future::ready(true),
        )
        .await;
        assert!(facts.host_services.is_empty());
        assert_eq!(facts.notes, ["infra:host_services_partial"]);
    }

    #[tokio::test]
    async fn the_linker_runs_no_search_when_no_incident_has_labels_it_can_use() {
        let budget = Budget::default();
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces: false,
                host_metrics: false,
                kubernetes: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: None,
            reader: Reader::Linker,
        };
        let found = read_calls(&scope, &AddressLists::default()).await;
        assert_eq!(found, Ok(Vec::new()));
    }

    #[tokio::test]
    async fn a_read_the_allowance_or_budget_cut_short_leaves_the_incident_unresolved() {
        use o2_enterprise::enterprise::alerts::incident_map::nodes::{Kinds, resolve_nodes};
        let budget = Budget::default();
        assert!(!budget.take(usize::MAX));
        let streams = vec!["default".to_string()];
        let scope = ReadScope {
            org: "acme",
            trace_streams: &streams,
            windows: Windows::trailing_hour(1_000_000_000),
            allowed: Allowed {
                traces: true,
                host_metrics: false,
                kubernetes: false,
            },
            budget: &budget,
            limiter: &Semaphore::new(STREAMS_IN_FLIGHT),
            rows: &Rows::default(),
            subject: None,
            reader: Reader::Linker,
        };
        let values = serde_json::json!({"host": "vm1"});
        let incidents = [IncidentLabels {
            id: "i1",
            group_values: &values,
        }];
        let fields = Arc::new(GroupFields::new(
            &o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file(),
        ));
        let found = read_anchors(&scope, &incidents, (false, &fields), never_called).await;
        assert!(!found.facts.calls_complete);
        assert!(found.notes.iter().any(|n| n == "infra:addresses_partial"));
        assert!(resolve_nodes(&found.facts, &Kinds::default()).is_empty());
    }
}
