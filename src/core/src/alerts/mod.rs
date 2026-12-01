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

use alert::to_float;
#[cfg(all(test, not(feature = "enterprise")))]
#[path = "incidents/fanout.rs"]
mod fanout;

use arrow_schema::{DataType, Schema};
use async_trait::async_trait;
use chrono::{Duration, Utc};
use config::{
    TIMESTAMP_COL_NAME, get_config, ider,
    meta::{
        alerts::{
            AggFunction, AlertConditionParams, Condition, ConditionList, Operator, QueryCondition,
            QueryType, TriggerCondition, TriggerEvalResults, alert::Alert,
            grouping::GroupObservation,
        },
        cluster::RoleGroup,
        promql::value::{Labels, Sample, Value as PromValue},
        search::{SearchEventContext, SearchEventType, SqlQuery},
        sql::{TableReferenceExt, resolve_stream_names_with_type},
        stream::StreamType,
    },
    utils::{
        base64,
        json::{Map, Value},
        sql::{quote_identifier, quote_like_pattern, quote_sql_string},
    },
};
use search::utils::is_permissable_function_error;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

use crate::{search as SearchService, service::setup_tracing_with_trace_id};

pub mod ack;
pub mod alert;
#[cfg(feature = "enterprise")]
pub mod alert_calibration;
pub mod auto_investigate_decisions;
pub mod backfill;
pub mod brief_types;
pub mod change_events;
pub mod composite;
pub mod composite_graph_lock;
pub mod derived_streams;
pub mod destination_usage;
pub mod destinations;
pub mod downtimes;
pub mod external_alerts;
#[cfg(feature = "enterprise")]
pub mod incident_title;
#[cfg(feature = "enterprise")]
pub mod incidents;
#[cfg(not(feature = "enterprise"))]
pub mod incidents {
    pub mod status_page;
}
pub mod leases;
pub mod lifecycle;
#[cfg(feature = "enterprise")]
pub mod membership_provider;
#[cfg(feature = "enterprise")]
pub mod mute;
pub mod notifications;
mod prom_rule;
pub mod rca_capabilities;
#[cfg(feature = "enterprise")]
pub mod rca_context;
#[cfg(feature = "enterprise")]
pub mod rca_live;
#[cfg(feature = "enterprise")]
pub mod rca_recheck;
#[cfg(feature = "enterprise")]
pub mod rca_resume;
#[cfg(feature = "enterprise")]
pub mod rca_runs;
#[cfg(feature = "enterprise")]
pub mod rca_steering;
#[cfg(feature = "enterprise")]
pub mod rca_turn;
pub mod recovery;
pub mod scheduler;
pub mod slack_destination;
pub mod slack_investigate;
pub mod slack_publish;
pub mod slack_view;
pub mod templates;
#[cfg(feature = "enterprise")]
pub mod what_changed;

pub enum AlertSeries<'a> {
    Onset,
    Impact(&'a [Condition]),
}

pub struct ScheduledEvaluation<'a> {
    pub org_id: &'a str,
    pub stream_name: Option<&'a str>,
    pub stream_type: StreamType,
    pub trigger_condition: &'a TriggerCondition,
    pub range: (Option<i64>, i64),
    pub search_type: Option<SearchEventType>,
    pub search_event_context: Option<SearchEventContext>,
    pub trace_id: Option<String>,
    pub user_id: Option<&'a str>,
    pub timeout_secs: i64,
    pub raw_promql_step: Option<i64>,
}

#[async_trait]
pub trait QueryConditionExt: Sync + Send + 'static {
    async fn evaluate_realtime(
        &self,
        row: Option<&Map<String, Value>>,
    ) -> Result<TriggerEvalResults, anyhow::Error>;

    async fn evaluate_scheduled(
        &self,
        evaluation: ScheduledEvaluation<'_>,
    ) -> Result<TriggerEvalResults, anyhow::Error>;
}

#[async_trait]
impl QueryConditionExt for QueryCondition {
    async fn evaluate_realtime(
        &self,
        row: Option<&Map<String, Value>>,
    ) -> Result<TriggerEvalResults, anyhow::Error> {
        let now = Utc::now().timestamp_micros();
        let mut eval_results = TriggerEvalResults {
            end_time: now,
            ..Default::default()
        };
        let row = match row {
            Some(row) => row,
            None => {
                return Ok(eval_results);
            }
        };
        if self.conditions.is_none() {
            return Ok(eval_results);
        }
        let conditions = self.conditions.as_ref().unwrap();
        if !conditions.evaluate(row).await {
            return Ok(eval_results);
        }
        eval_results.data = Some(vec![row.to_owned()]);
        return Ok(eval_results);
    }

    async fn evaluate_scheduled(
        &self,
        evaluation: ScheduledEvaluation<'_>,
    ) -> Result<TriggerEvalResults, anyhow::Error> {
        let ScheduledEvaluation {
            org_id,
            stream_name,
            stream_type,
            trigger_condition,
            range: (start_time, end_time),
            search_type,
            search_event_context,
            trace_id,
            user_id,
            timeout_secs,
            raw_promql_step,
        } = evaluation;
        let trace_id = trace_id.unwrap_or_else(ider::generate_trace_id);
        // create context with trace_id
        let eval_span = setup_tracing_with_trace_id(
            &trace_id,
            tracing::info_span!("service:alerts:evaluate_scheduled"),
        )
        .await;

        let mut eval_results = TriggerEvalResults {
            end_time,
            ..Default::default()
        };
        let sql = match self.query_type {
            QueryType::Custom => {
                let (Some(stream_name), Some(v)) = (stream_name, self.conditions.as_ref()) else {
                    // CustomQuery type needs to provide source StreamName.
                    // CustomQuery is only used by Alerts' triggers.
                    return Ok(eval_results);
                };

                build_sql(org_id, stream_name, stream_type, self, v).await?
            }
            QueryType::SQL => {
                let Some(v) = self.sql.as_ref() else {
                    return Ok(eval_results);
                };
                if v.is_empty() {
                    return Ok(eval_results);
                } else {
                    v.to_string()
                }
            }
            QueryType::Slo => {
                // An SLO alert runs no query — it reads the running aggregate
                // the ingest pass already computed, so several alerts on one
                // SLO cost only cheap status reads and no extra raw-data
                // scans. `alert.rs` branches before reaching here; this arm
                // keeps the dispatch exhaustive so a mis-routed SLO alert
                // degrades to "nothing matched" rather than running an empty
                // SQL string.
                return Ok(eval_results);
            }
            QueryType::PromQL => {
                if self.promql_rule_mode {
                    anyhow::ensure!(
                        user_id.is_none() && raw_promql_step.is_none(),
                        "Rule evaluation does not accept a user or raw sample step"
                    );
                    return prom_rule::evaluate(
                        self,
                        org_id,
                        end_time,
                        &trace_id,
                        search_event_context,
                    )
                    .await;
                }
                let Some(v) = self.promql.as_ref() else {
                    return Ok(eval_results);
                };
                if v.is_empty() {
                    return Ok(eval_results);
                }
                let start = if let Some(start_time) = start_time {
                    start_time
                } else {
                    end_time
                        - Duration::try_minutes(trigger_condition.period)
                            .unwrap()
                            .num_microseconds()
                            .unwrap()
                };
                let end = end_time;
                let condition = raw_promql_step.is_none().then(|| {
                    let condition = self.promql_condition.as_ref().unwrap();
                    (condition, to_float(&condition.value))
                });
                // Per-series alerts need unfiltered readings to observe recovery when a series
                // would otherwise disappear behind the firing threshold.
                let query = if self.promql_multi_alert || raw_promql_step.is_some() {
                    format!("({v})")
                } else {
                    let (condition, promql_critical) = condition.unwrap();
                    // Like SQL HAVING, widening keeps the warning band observable for
                    // classification below.
                    let promql_filter = config::meta::alerts::aggregation_level::widened_threshold(
                        condition.operator,
                        promql_critical,
                        self.promql_warning_value,
                    );
                    format!(
                        "({}) {} {}",
                        v,
                        match &condition.operator {
                            &Operator::EqualTo => "==".to_string(),
                            _ => condition.operator.to_string(),
                        },
                        promql_filter
                    )
                };
                let req = promql_service::MetricsQueryRequest {
                    query,
                    start,
                    end,
                    step: raw_promql_step.unwrap_or_else(|| {
                        std::cmp::max(
                            ::promql::micros(::promql::MINIMAL_INTERVAL),
                            (end - start) / ::promql::MAX_DATA_POINTS,
                        )
                    }),
                    query_exemplars: false,
                    use_cache: None,
                    search_type: Some(SearchEventType::Alerts),
                    regions: vec![],
                    clusters: vec![],
                    search_event_context,
                };
                // check super cluster
                #[cfg(not(feature = "enterprise"))]
                let is_super_cluster = false;
                #[cfg(feature = "enterprise")]
                let is_super_cluster = o2_enterprise::enterprise::common::config::get_config()
                    .super_cluster
                    .enabled;
                let resp = match promql_service::search::search(
                    &trace_id,
                    org_id,
                    &req,
                    user_id.unwrap_or_default(),
                    timeout_secs,
                    is_super_cluster,
                )
                .await
                {
                    Ok(v) if !v.warnings.is_empty() => {
                        return Err(anyhow::anyhow!(
                            "Partial response: {}",
                            v.warnings.join(", ")
                        ));
                    }
                    Ok(v) => v.value,
                    // A failed search is an ERROR, not an empty result. Returning
                    // Ok here would record outcome=Normal/level=Ok and refresh
                    // `level_at`, silently clearing a prior Critical — an error
                    // must leave the level untouched.
                    Err(e) => {
                        return Err(anyhow::anyhow!("PromQL search error for alert query: {e}"));
                    }
                };
                if raw_promql_step.is_some() {
                    eval_results.data = Some(raw_promql_rows(resp)?);
                    return Ok(eval_results);
                }
                let PromValue::Matrix(value) = resp else {
                    return Err(anyhow::anyhow!(
                        "PromQL query returned unexpected (non-matrix) response: {resp:?}"
                    ));
                };
                let (condition, promql_critical) = condition.unwrap();
                let values: Vec<_> = value
                    .iter()
                    .map(|series| promql_sample_row(&series.labels, series.samples.last().unwrap()))
                    .collect();

                // Two axes, exactly like aggregation: each SERIES is classified
                // against the promql condition value, then the SERIES COUNT is
                // gated by `trigger_condition`. Counting series alone would
                // ignore severity and fire spuriously on the widened set.
                let series_values: Vec<f64> = values
                    .iter()
                    .filter_map(|v| v.get("value").and_then(|x| x.as_f64()))
                    .collect();
                let level = config::meta::alerts::aggregation_level::evaluate_level_over_items(
                    &series_values,
                    condition.operator,
                    promql_critical,
                    self.promql_warning_value,
                    trigger_condition,
                );
                // Worst series' value, so history reports one coherent
                // observation rather than a bare series count. Direction is
                // operator-aware: for `<`/`<=` the worst offender is the MIN.
                //
                // KNOWN LIMITATION, single alerts only: their filter is widened
                // just to the warning level, so a healthy run returns no series
                // and records actual_value=None — history shows "— → Ok".
                // Per-series alerts run unfiltered (above) and record the real
                // healthy reading.
                eval_results.actual_value = config::meta::alerts::level::worst_observed_value(
                    &series_values,
                    condition.operator,
                );
                // Label the worst series by its PromQL labels, so history shows
                // which series the value came from.
                eval_results.group_label = eval_results.actual_value.and_then(|w| {
                    values
                        .iter()
                        .find(|v| v.get("value").and_then(|x| x.as_f64()) == Some(w))
                        .map(|v| {
                            v.iter()
                                .filter(|(k, _)| k != &"_timestamp" && k != &"value")
                                .map(|(k, val)| match val.as_str() {
                                    Some(s) => format!("{k}={s}"),
                                    None => format!("{k}={val}"),
                                })
                                .collect::<Vec<_>>()
                                .join(",")
                        })
                        .filter(|label| !label.is_empty())
                });
                // ── Per-series fan-out ──────────────────────────────────────
                // Purely additive, like the aggregation path below: the
                // worst-series collapse computed above is what the single
                // per-evaluation trigger record needs; this only ADDS the
                // per-series view.
                if self.promql_multi_alert {
                    eval_results.group_classification =
                        Some(config::meta::alerts::grouping::classify_promql_series(
                            &values,
                            condition.operator,
                            promql_critical,
                            self.promql_warning_value,
                            get_config().limit.alert_max_groups,
                        ));
                }

                eval_results.level = level;
                eval_results.data = level.map(|_| values);
                log::info!(
                    "Alert evaluate: trace_id: {trace_id}, PromQL query {v} returned response after filtering: {eval_results:?}"
                );
                return Ok(eval_results);
            }
        };

        check_query_streams(org_id, stream_type, &sql, trigger_condition.period).await?;

        let mut time_diff = Duration::try_minutes(trigger_condition.period)
            .unwrap()
            .num_microseconds()
            .unwrap();
        let start_time = if let Some(start_time) = start_time {
            time_diff = end_time - start_time;
            Some(start_time)
        } else {
            Some(end_time - time_diff)
        };
        // Hybrid count evaluation — decide from a COUNT(*) pre-query and fetch
        // rows only as a notification sample. Guards, in order:
        //  - threshold bypass (search_event_type) — no threshold, no hybrid;
        //  - aggregation — already exact, needs per-group rows;
        //  - VRL — transforms rows post-query, a SQL count could disagree;
        //  - multi-window — separate SQL list, out of scope v1.
        let hybrid = self.search_event_type.is_none()
            && self.aggregation.is_none()
            && self.vrl_function.is_none()
            && self
                .multi_time_range
                .as_ref()
                .is_none_or(|mtr| mtr.is_empty())
            && matches!(
                config::meta::alerts::level::evaluation_strategy(
                    trigger_condition,
                    get_config().limit.alert_hybrid_count_threshold,
                ),
                config::meta::alerts::level::EvaluationStrategy::CountPlusSample { .. }
            );

        // Exact count from the COUNT(*) pre-query; also carries the decision.
        let mut hybrid_exact_count: Option<f64> = None;
        if hybrid {
            let count_resp = run_alert_count_query(
                &trace_id,
                org_id,
                stream_type,
                &sql,
                (start_time.unwrap_or(end_time - time_diff), end_time),
                search_type,
                search_event_context.clone(),
                user_id,
                timeout_secs,
            )
            .await?;
            let exact = count_resp.0;
            eval_results.query_took = Some(count_resp.1);
            eval_results.actual_value = Some(exact);
            let level = config::meta::alerts::level::evaluate_level(exact, trigger_condition);
            eval_results.level = level;
            if level.is_none() {
                // Not firing: the count alone decides. No payload query at all
                // — a healthy hybrid evaluation is CHEAPER than the old
                // 100-row floor fetch.
                return Ok(eval_results);
            }
            hybrid_exact_count = Some(exact);
        }

        // Per-group evaluation reads a page sized to the max-groups cap, not to
        // the threshold: a multi-alert's count gate is always "any group", so
        // `required_search_size` would ask for a handful of rows and the
        // fan-out would see a fraction of the groups.
        let multi_group_cap = self
            .aggregation
            .as_ref()
            .filter(|a| a.multi_alert && a.group_by.as_ref().is_some_and(|g| !g.is_empty()))
            .map(|_| get_config().limit.alert_max_groups);

        let size = if self.search_event_type.is_some() {
            -1
        } else if let Some(cap) = multi_group_cap {
            // ONE row past the cap, so a full page is itself the overflow
            // signal and the persisted counts can honestly be marked lower
            // bounds. `cap == 0` means unlimited.
            if cap == 0 { -1 } else { cap as i64 + 1 }
        } else if hybrid {
            // Decision already made from the exact count; this fetch is only
            // the notification payload sample.
            config::meta::alerts::level::PAYLOAD_SAMPLE_ROWS
        } else {
            config::meta::alerts::level::required_search_size(trigger_condition)
        };

        let req_start = std::time::Instant::now();
        let resp = if self
            .multi_time_range
            .as_ref()
            .is_some_and(|mtr| !mtr.is_empty())
        {
            let req = config::meta::search::MultiStreamRequest {
                sql: {
                    let mut sqls =
                        Vec::with_capacity(self.multi_time_range.as_ref().unwrap().len() + 1);
                    sqls.push(SqlQuery {
                        sql: sql.clone(),
                        start_time,
                        end_time: Some(end_time),
                        query_fn: None,
                        is_old_format: false,
                    });
                    for timerange in self.multi_time_range.as_ref().unwrap() {
                        let (offset, unit) = timerange.offset.split_at(timerange.offset.len() - 1);
                        // Default is 1 if parsing fails
                        let offset = offset.parse::<i64>().unwrap_or(1);
                        let end_time = match unit {
                            "h" => {
                                end_time
                                    - Duration::try_hours(offset)
                                        .unwrap()
                                        .num_microseconds()
                                        .unwrap()
                            }
                            "d" => {
                                end_time
                                    - Duration::try_days(offset)
                                        .unwrap()
                                        .num_microseconds()
                                        .unwrap()
                            }
                            "w" => {
                                end_time
                                    - Duration::try_weeks(offset)
                                        .unwrap()
                                        .num_microseconds()
                                        .unwrap()
                            }
                            "M" => {
                                end_time
                                    - Duration::try_days(offset * 30)
                                        .unwrap()
                                        .num_microseconds()
                                        .unwrap()
                            }
                            // Default to minutes
                            _ => {
                                end_time
                                    - Duration::try_minutes(offset)
                                        .unwrap()
                                        .num_microseconds()
                                        .unwrap()
                            }
                        };
                        sqls.push(SqlQuery {
                            sql: sql.clone(),
                            start_time: Some(end_time - time_diff),
                            end_time: Some(end_time),
                            query_fn: None,
                            is_old_format: false,
                        });
                    }
                    sqls
                },
                encoding: config::meta::search::RequestEncoding::Empty,
                regions: vec![],
                clusters: vec![],
                timeout: timeout_secs,
                search_type,
                search_event_context,
                from: 0,
                size,
                start_time: 0, // ignored
                end_time: 0,   // ignored
                sort_by: None,
                quick_mode: false,
                track_total_hits: false,
                uses_zo_fn: false,
                query_fn: self.vrl_function.clone(),
                skip_wal: false,
                use_index: true,
                index_type: "".to_string(),
                per_query_response: false, // Will return results in single array
            };
            log::debug!(
                "evaluate_scheduled trace_id: {trace_id}, begin to call SearchService::search_multi, {req:?}"
            );
            SearchService::grpc_search::grpc_search_multi(
                &trace_id,
                org_id,
                stream_type,
                user_id.map(str::to_owned),
                &req,
                Some(RoleGroup::Background),
            )
            .instrument(eval_span)
            .await
            // SearchService::search_multi(&trace_id, org_id, stream_type, None, &req).await
        } else {
            let encode_query_fn = if let Some(v) = &self.vrl_function {
                match base64::decode_url(v) {
                    Ok(v) => Some(v),
                    Err(e) => {
                        return Err(anyhow::anyhow!(
                            "Error decoding alert vrl query function: {e}"
                        ));
                    }
                }
            } else {
                None
            };
            // fire the query
            let req = config::meta::search::Request {
                query: config::meta::search::Query {
                    sql: sql.clone(),
                    size,
                    start_time: start_time.unwrap(),
                    end_time,
                    query_fn: encode_query_fn,
                    ..Default::default()
                },
                encoding: config::meta::search::RequestEncoding::Empty,
                regions: vec![],
                clusters: vec![],
                timeout: timeout_secs,
                search_type,
                search_event_context,
                use_cache: false,
                use_index: true,
                clear_cache: false,
                local_mode: None,
                agent_options: None,
                raw_streams: None,
            };
            log::debug!(
                "evaluate_scheduled trace_id: {trace_id}, begin to call SearchService::search, {req:?}"
            );
            // SearchService::search(&trace_id, org_id, stream_type, None, &req).await
            SearchService::grpc_search::grpc_search(
                &trace_id,
                org_id,
                stream_type,
                user_id.map(str::to_owned),
                &req,
                Some(RoleGroup::Background),
            )
            .instrument(eval_span)
            .await
        };

        // Resp hits can be of two types -
        // 1. Vec<Map<String, Value>> - for normal alert
        // 2. Vec<Vec<Map<String, Value>>> - for multi_time_range alert
        let resp = match resp {
            Ok(v) => {
                // the search request doesn't via cache layer, so need report usage separately
                http_report_metrics(
                    req_start,
                    org_id,
                    stream_type,
                    "200",
                    "_search",
                    &SearchEventType::Alerts.to_string(),
                    "",
                );
                complete_response(v)?
            }
            Err(e) => {
                if let infra::errors::Error::ErrorCode(e) = e {
                    return Err(anyhow::anyhow!(
                        "{} {}",
                        e.get_message(),
                        e.get_inner_message()
                    ));
                } else {
                    return Err(anyhow::anyhow!("{}", e));
                }
            }
        };
        let mut records = vec![];
        resp.hits.iter().for_each(|hit| {
            match hit {
                Value::Object(hit) => records.push(hit.clone()),
                // For multi timerange alerts, the hits can be an array of hits
                Value::Array(hits) => hits.iter().for_each(|hit| {
                    if let Value::Object(hit) = hit {
                        records.push(hit.clone());
                    }
                }),
                _ => {}
            }
        });
        log::debug!(
            "alert trace_id: {trace_id}, resp hits len:{:#?}",
            records.len()
        );
        eval_results.query_took = Some(resp.took as i64);
        // Apply the threshold when the search event type is unset or explicitly
        // set to `Alerts`. Any other search event type bypasses the threshold.
        let apply_threshold = match self.search_event_type {
            None => true,
            Some(search_event_type) => search_event_type == SearchEventType::Alerts,
        };
        eval_results.data = if apply_threshold {
            match self.aggregation.as_ref() {
                // ── Aggregation alerts ──────────────────────────────────────
                // The threshold is `having.value` / `warning_value` applied to
                // each row's aggregate, NOT a row count. The SQL HAVING was
                // widened to the less severe threshold, so the returned set
                // deliberately includes the warning band and MUST be
                // re-classified here — counting rows would both ignore severity
                // and fire spuriously on the widened set.
                Some(agg) => {
                    // Classify each group's aggregate, then re-apply the
                    // GROUP-COUNT threshold. Both axes must hold — dropping the
                    // count silently rewrites "for at least 3 groups" as "for
                    // any group".
                    let col = if self.query_type == QueryType::SQL {
                        &agg.having.column
                    } else {
                        "alert_agg_value"
                    };
                    let classified: Vec<_> = records
                        .iter()
                        .filter_map(|r| r.get(col).and_then(|v| v.as_f64()))
                        .collect();

                    let level =
                        config::meta::alerts::aggregation_level::evaluate_aggregation_alert(
                            &classified,
                            agg,
                            trigger_condition,
                        )
                        .unwrap_or(None);

                    // Report the worst group's value, so history's
                    // "fired at X against Y" is one coherent observation.
                    // Direction is operator-aware: for `<`/`<=` the worst
                    // offender is the MIN, not the max.
                    //
                    // KNOWN LIMITATION: the HAVING filter is widened only to
                    // the warning level, so a healthy run returns no rows and
                    // records actual_value=None — history shows "— → Ok".
                    // Dropping the filter would cost a full per-group fetch on
                    // every healthy evaluation; deliberately deferred to the
                    // SLO work.
                    let offenders: Vec<f64> = classified
                        .iter()
                        .filter(|v| {
                            config::meta::alerts::aggregation_level::evaluate_aggregation_level(
                                **v, agg,
                            )
                            .ok()
                            .flatten()
                            .is_some()
                        })
                        .cloned()
                        .collect();
                    let worst = config::meta::alerts::level::worst_observed_value(
                        &offenders,
                        agg.having.operator,
                    );

                    // Identify WHICH group produced the worst value, so history
                    // reads "avg(cpu)=97.2 for host=b" and not just a number.
                    // Label = the group_by columns of that row.
                    let group_label = worst.and_then(|w| {
                        let group_by = agg.group_by.as_deref().unwrap_or(&[]);
                        if group_by.is_empty() {
                            return None;
                        }
                        records
                            .iter()
                            .find(|r| r.get(col).and_then(|v| v.as_f64()) == Some(w))
                            .map(|r| {
                                group_by
                                    .iter()
                                    .filter_map(|col| {
                                        r.get(col).map(|v| match v.as_str() {
                                            Some(s) => format!("{col}={s}"),
                                            None => format!("{col}={v}"),
                                        })
                                    })
                                    .collect::<Vec<_>>()
                                    .join(",")
                            })
                            .filter(|label| !label.is_empty())
                    });

                    eval_results.level = level;
                    eval_results.actual_value = worst;
                    eval_results.group_label = group_label;

                    // ── Per-group fan-out ───────────────────────────────────
                    // Purely additive: everything above still runs, because the
                    // worst-group collapse is what the single per-evaluation
                    // trigger record needs and what every non-multi alert is
                    // evaluated by. This only *adds* the per-group view.
                    if let Some(cap) = multi_group_cap
                        && let Some(group_by) = agg.group_by.as_ref()
                    {
                        // Labels come from the SHARED extractor, not a local
                        // copy: dispatch keys each group's notification
                        // payload by `group_key(row_group_labels(row))`, so if
                        // the two renderings ever diverged, every dispatch
                        // item would fail to find its row and the feature
                        // would break silently.
                        let observations: Vec<GroupObservation> = records
                            .iter()
                            .filter_map(|r| {
                                let value = r.get(col)?.as_f64()?;
                                let labels =
                                    config::meta::alerts::dispatch::row_group_labels(r, group_by);
                                Some(GroupObservation::new(labels, value))
                            })
                            .collect();

                        let classification = config::meta::alerts::grouping::classify_groups_by(
                            observations,
                            |v| {
                                config::meta::alerts::aggregation_level::evaluate_aggregation_level(
                                    v, agg,
                                )
                                .ok()
                                .flatten()
                            },
                            cap,
                        );

                        // Both facts come free from the classification: the
                        // page filled if we got everything we asked for, and it
                        // reached healthy groups if not every observed group
                        // was firing. Together they decide whether the counts
                        // are exact and whether absence proves disappearance.
                        let observed = classification.groups.len() + classification.dropped.len();
                        let page = config::meta::alerts::grouping::FetchPage {
                            filled: size > 0 && records.len() as i64 >= size,
                            reached_healthy: classification.firing_observed < observed,
                        };

                        eval_results.group_classification = Some(classification.with_page(page));
                    }

                    level.map(|_| records)
                }
                // ── Count-based alerts ──────────────────────────────────────
                None => {
                    // Hybrid mode already decided from COUNT(*) — and it only
                    // reaches here when firing, so `data` is Some
                    // unconditionally. Re-deriving from the 100-row payload
                    // sample would silently overwrite the exact count with a
                    // clamped one.
                    if let Some(exact) = hybrid_exact_count {
                        eval_results.actual_value = Some(exact);
                        // level already set from the exact count
                        Some(records)
                    } else {
                        let actual = records.len() as f64;
                        let level =
                            config::meta::alerts::level::evaluate_level(actual, trigger_condition);
                        eval_results.actual_value = Some(actual);
                        // The fetch was capped at `size`; a full page means the
                        // true count may be higher — record it as a lower bound
                        // so history can render "≥ N".
                        eval_results.value_is_lower_bound =
                            size > 0 && records.len() as i64 >= size;
                        eval_results.level = level;
                        level.map(|_| records)
                    }
                }
            }
        } else {
            // Threshold bypassed (non-alert search event types) — no level.
            Some(records)
        };

        Ok(eval_results)
    }
}

fn raw_promql_rows(value: PromValue) -> anyhow::Result<Vec<Map<String, Value>>> {
    let series = match value {
        PromValue::Matrix(series) => series,
        PromValue::Range(series) => vec![series],
        PromValue::None => Vec::new(),
        other => anyhow::bail!("PromQL query returned unexpected range response: {other:?}"),
    };
    Ok(series
        .iter()
        .flat_map(|series| {
            series
                .samples
                .iter()
                .map(move |sample| promql_sample_row(&series.labels, sample))
        })
        .collect())
}

fn promql_sample_row(labels: &Labels, sample: &Sample) -> Map<String, Value> {
    let mut row = Map::with_capacity(labels.len() + 2);
    row.extend(
        labels
            .iter()
            .map(|label| (label.name.to_string(), label.value.to_string().into())),
    );
    row.insert("_timestamp".to_string(), sample.timestamp.into());
    row.insert("value".to_string(), sample.value.into());
    row
}

/// Checks that every stream in the alert SQL exists and allows the alert period.
async fn check_query_streams(
    org_id: &str,
    stream_type: StreamType,
    sql: &str,
    period: i64,
) -> Result<(), anyhow::Error> {
    let stream_refs = resolve_stream_names_with_type(sql)
        .map_err(|e| anyhow::anyhow!("Error resolving stream names in SQL query: {e}"))?;

    for stream_ref in stream_refs.iter() {
        let stream = stream_ref.stream_name();
        // A JOIN may name another type, e.g. "enrichment_tables".tbl in a logs alert.
        let stream_type = stream_ref.get_stream_type(stream_type);
        if infra::schema::get_stream_schema_from_cache(org_id, &stream, stream_type)
            .await
            .is_none()
        {
            return Err(anyhow::anyhow!(
                "Stream \"{stream}\" not found in schema, skipping alert evaluation"
            ));
        };

        if let Some(settings) = infra::schema::get_settings(org_id, &stream, stream_type).await {
            let max_query_range = settings.max_query_range;
            if max_query_range > 0 && period > max_query_range.saturating_mul(60) {
                return Err(anyhow::anyhow!(
                    "Query period is greater than max query range of {max_query_range} hours for stream \"{stream}\""
                ));
            }
        }
    }
    Ok(())
}

/// Run the COUNT(*) decision query for a hybrid count-based alert.
///
/// Returns `(exact_count, query_took_ms)`. The user's SQL runs verbatim inside
/// the wrapper, over the same time window the payload query would use, so the
/// two cannot disagree about which rows exist.
#[allow(clippy::too_many_arguments)]
async fn run_alert_count_query(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    sql: &str,
    (start_time, end_time): (i64, i64),
    search_type: Option<SearchEventType>,
    search_event_context: Option<SearchEventContext>,
    user_id: Option<&str>,
    timeout_secs: i64,
) -> Result<(f64, i64), anyhow::Error> {
    let req = config::meta::search::Request {
        query: config::meta::search::Query {
            sql: config::meta::alerts::level::count_query_sql(sql),
            // COUNT(*) over a subquery yields exactly one row.
            size: 1,
            start_time,
            end_time,
            query_fn: None, // guard upstream: hybrid excludes VRL alerts
            ..Default::default()
        },
        encoding: config::meta::search::RequestEncoding::Empty,
        regions: vec![],
        clusters: vec![],
        timeout: timeout_secs,
        search_type,
        search_event_context,
        use_cache: false,
        use_index: true,
        clear_cache: false,
        local_mode: None,
        agent_options: None,
        raw_streams: None,
    };
    let resp = SearchService::grpc_search::grpc_search(
        trace_id,
        org_id,
        stream_type,
        user_id.map(str::to_owned),
        &req,
        Some(RoleGroup::Background),
    )
    .await?;
    alert_count(resp)
}

/// The exact count and its query time from a COUNT(*) response. [pure]
fn alert_count(resp: config::meta::search::Response) -> Result<(f64, i64), anyhow::Error> {
    let resp = complete_response(resp)?;
    let count = resp
        .hits
        .first()
        .and_then(|h| h.get("zo_alert_count"))
        .and_then(|v| v.as_f64().or_else(|| v.as_i64().map(|i| i as f64)))
        .ok_or_else(|| anyhow::anyhow!("alert count query returned no zo_alert_count column"))?;
    Ok((count, resp.took as i64))
}

/// The response with its permissible function errors cleared, or Err if it is still partial. [pure]
fn complete_response(
    mut resp: config::meta::search::Response,
) -> Result<config::meta::search::Response, anyhow::Error> {
    if is_permissable_function_error(&resp.function_error) {
        resp.function_error.clear();
        resp.is_partial = false;
    }
    if resp.is_partial {
        return Err(anyhow::anyhow!(
            "Partial response: {}",
            resp.function_error.join(", ")
        ));
    }
    Ok(resp)
}

#[async_trait]
pub trait ConditionListExt: Sync + Send + 'static {
    async fn len(&self) -> u32;
    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error>;
    async fn is_empty(&self) -> bool;
}

#[async_trait]
impl ConditionListExt for ConditionList {
    /// Returns end node count of a Condition list
    async fn len(&self) -> u32 {
        match self {
            ConditionList::OrNode { or: conditions }
            | ConditionList::AndNode { and: conditions } => {
                let mut count = 0;
                for condition in conditions.iter() {
                    count += condition.len().await
                }
                count
            }
            ConditionList::NotNode { not: inner } => inner.len().await,
            ConditionList::EndCondition(_) => 1,
            ConditionList::LegacyConditions(conditions) => conditions.len() as u32,
        }
    }

    /// Converts Condition list to SQL query as per schema
    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error> {
        match self {
            ConditionList::OrNode { or: conditions } => {
                let mut cond_sql_list = Vec::new();
                for condition in conditions.iter() {
                    cond_sql_list.push(condition.to_sql(schema).await?);
                }
                Ok(format!("({})", cond_sql_list.join(" OR ")))
            }
            ConditionList::LegacyConditions(conditions) => {
                let mut cond_sql_list = Vec::new();
                for cond in conditions {
                    let data_type = match schema.field_with_name(&cond.column) {
                        Ok(field) => field.data_type(),
                        Err(_) => {
                            return Err(anyhow::anyhow!("Column {} not found", cond.column));
                        }
                    };
                    cond_sql_list.push(build_expr(cond, "", data_type)?);
                }
                Ok(format!("({})", cond_sql_list.join(" AND ")))
            }
            ConditionList::AndNode { and: conditions } => {
                let mut cond_sql_list = Vec::new();
                for condition in conditions.iter() {
                    cond_sql_list.push(condition.to_sql(schema).await?);
                }
                Ok(format!("({})", cond_sql_list.join(" AND ")))
            }
            ConditionList::NotNode { not: inner } => {
                Ok(format!("NOT ({})", inner.to_sql(schema).await?))
            }
            ConditionList::EndCondition(node) => {
                let data_type = match schema.field_with_name(&node.column) {
                    Ok(field) => field.data_type(),
                    Err(_) => {
                        return Err(anyhow::anyhow!("Column {} not found", node.column));
                    }
                };
                build_expr(node, "", data_type)
            }
        }
    }

    async fn is_empty(&self) -> bool {
        match self {
            ConditionList::OrNode { or: conditions } => {
                for condition in conditions.iter() {
                    if condition.is_empty().await {
                        return true;
                    }
                }
                false
            }
            ConditionList::AndNode { and: conditions } => {
                for condition in conditions.iter() {
                    if !condition.is_empty().await {
                        return false;
                    }
                }
                true
            }
            ConditionList::NotNode { not: inner } => inner.is_empty().await,
            ConditionList::LegacyConditions(conditions) => conditions.is_empty(),
            ConditionList::EndCondition(_) => false,
        }
    }
}

#[async_trait]
pub trait ConditionExt: Sync + Send + 'static {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool;
}

#[async_trait]
impl ConditionExt for ConditionList {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool {
        match self {
            ConditionList::OrNode { or: conditions } => {
                let mut eval = false;
                for condition in conditions {
                    eval = eval || condition.evaluate(row).await
                }
                eval
            }
            ConditionList::LegacyConditions(conditions) => {
                let mut eval = true;
                for condition in conditions {
                    eval = eval && condition.evaluate(row).await
                }
                eval
            }
            ConditionList::AndNode { and: conditions } => {
                let mut eval = true;
                for condition in conditions {
                    eval = eval && condition.evaluate(row).await
                }
                eval
            }
            ConditionList::NotNode { not: conditions } => !conditions.evaluate(row).await,
            ConditionList::EndCondition(condition) => condition.evaluate(row).await,
        }
    }
}

#[async_trait]
impl ConditionExt for Condition {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool {
        // this is a special case introduced for draft workflows
        // ideal in other places FE does not allow empty cols,
        // but on BE we do not have specific restrictions, so when col is empty
        // it is UB. Thus we use that for draft workflows and cond always evaluates to true
        if self.column.is_empty() {
            return true;
        }
        let resolved = resolve_column(row, &self.column);
        match self.operator {
            Operator::IsNull => return resolved.is_none_or(Value::is_null),
            Operator::IsNotNull => return resolved.is_some_and(|v| !v.is_null()),
            Operator::IsEmpty => return resolved.is_none_or(is_empty_value),
            Operator::IsNotEmpty => {
                return resolved.is_some_and(|v| !is_empty_value(v));
            }
            _ => {}
        }
        let val = match resolved {
            Some(val) => val,
            None => {
                return false;
            }
        };
        if let Some(result) = config::meta::alerts::condition_ops::evaluate_extended(
            &self.operator,
            val,
            &self.value,
            self.is_case_insensitive(),
        ) {
            return result;
        }
        match val {
            Value::String(v) => {
                let con_val = self.value.as_str().unwrap_or_default().trim_matches('"');
                let (val, con_val) = if self.is_case_insensitive() {
                    (
                        std::borrow::Cow::Owned(v.to_lowercase()),
                        std::borrow::Cow::Owned(con_val.to_lowercase()),
                    )
                } else {
                    (
                        std::borrow::Cow::Borrowed(v.as_str()),
                        std::borrow::Cow::Borrowed(con_val),
                    )
                };
                let (val, con_val) = (val.as_ref(), con_val.as_ref());
                match self.operator {
                    Operator::EqualTo => val == con_val,
                    Operator::NotEqualTo => val != con_val,
                    Operator::GreaterThan => val > con_val,
                    Operator::GreaterThanEquals => val >= con_val,
                    Operator::LessThan => val < con_val,
                    Operator::LessThanEquals => val <= con_val,
                    Operator::Contains => val.contains(con_val),
                    Operator::NotContains => !val.contains(con_val),
                    _ => false,
                }
            }
            Value::Number(_) => {
                let val = val.as_f64().unwrap_or_default();
                let con_val = if self.value.is_number() {
                    self.value.as_f64().unwrap_or_default()
                } else {
                    self.value
                        .as_str()
                        .unwrap_or_default()
                        .parse()
                        .unwrap_or_default()
                };
                match self.operator {
                    Operator::EqualTo => val == con_val,
                    Operator::NotEqualTo => val != con_val,
                    Operator::GreaterThan => val > con_val,
                    Operator::GreaterThanEquals => val >= con_val,
                    Operator::LessThan => val < con_val,
                    Operator::LessThanEquals => val <= con_val,
                    _ => false,
                }
            }
            Value::Bool(v) => {
                let val = v.to_owned();
                let con_val = if self.value.is_boolean() {
                    self.value.as_bool().unwrap_or_default()
                } else {
                    self.value
                        .as_str()
                        .unwrap_or_default()
                        .parse()
                        .unwrap_or_default()
                };
                match self.operator {
                    Operator::EqualTo => val == con_val,
                    Operator::NotEqualTo => val != con_val,
                    _ => false,
                }
            }
            Value::Null => {
                matches!(self.operator, Operator::EqualTo)
                    && matches!(&self.value, Value::String(v) if v == "null")
            }
            _ => false,
        }
    }
}

// Trait implementations for AlertConditionParams to support both v1 and v2
#[async_trait]
impl ConditionExt for AlertConditionParams {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool {
        match self {
            AlertConditionParams::V1(conditions) => conditions.evaluate(row).await,
            AlertConditionParams::V2(conditions) => conditions.evaluate(row).await,
        }
    }
}

#[async_trait]
impl ConditionListExt for AlertConditionParams {
    async fn len(&self) -> u32 {
        match self {
            AlertConditionParams::V1(conditions) => conditions.len().await,
            AlertConditionParams::V2(conditions) => conditions.conditions.len() as u32,
        }
    }

    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error> {
        match self {
            AlertConditionParams::V1(conditions) => conditions.to_sql(schema).await,
            AlertConditionParams::V2(conditions) => conditions.to_sql(schema).await,
        }
    }

    async fn is_empty(&self) -> bool {
        match self {
            AlertConditionParams::V1(conditions) => conditions.is_empty().await,
            AlertConditionParams::V2(conditions) => conditions.conditions.is_empty(),
        }
    }
}

// Trait and implementation for ConditionGroup (V2 format)
#[async_trait]
pub trait ConditionGroupExt: Sync + Send + 'static {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool;
    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error>;
}

#[async_trait]
impl ConditionGroupExt for config::meta::alerts::ConditionGroup {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool {
        evaluate_condition_items(&self.conditions, row).await
    }

    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error> {
        if self.conditions.is_empty() {
            return Ok("".to_string());
        }

        // Convert items to SQL left-to-right with operators
        let mut sql_parts = Vec::new();
        for item in &self.conditions {
            sql_parts.push(condition_item_to_sql(item, schema).await?);
        }

        // Apply logical operators left-to-right
        // The logicalOperator on an item indicates the operator that comes BEFORE that item
        if sql_parts.len() == 1 {
            return Ok(format!("({})", sql_parts[0]));
        }

        let mut result = sql_parts[0].clone();
        for (item, item_sql) in self.conditions.iter().skip(1).zip(sql_parts.iter().skip(1)) {
            // Use the current item's logical operator (it indicates the operator before this item)
            // Concatenate with the operator, relying on SQL operator precedence
            match item.logical_operator() {
                config::meta::alerts::LogicalOperator::And => {
                    result = format!("{} AND {}", result, item_sql);
                }
                config::meta::alerts::LogicalOperator::Or => {
                    result = format!("{} OR {}", result, item_sql);
                }
            }
        }

        // Wrap the entire result in parentheses at the end
        Ok(format!("({})", result))
    }
}

// Trait implementation for ConditionItem
#[async_trait]
impl ConditionGroupExt for config::meta::alerts::ConditionItem {
    async fn evaluate(&self, row: &Map<String, Value>) -> bool {
        match self {
            config::meta::alerts::ConditionItem::Condition(v) => {
                evaluate_condition(
                    row,
                    &v.column,
                    &v.operator,
                    &v.value,
                    v.in_memory_case_insensitive(),
                )
                .await
            }
            config::meta::alerts::ConditionItem::Group { conditions, .. } => {
                evaluate_condition_items(conditions, row).await
            }
        }
    }

    async fn to_sql(&self, schema: &Schema) -> Result<String, anyhow::Error> {
        condition_item_to_sql(self, schema).await
    }
}

/// Evaluates a list of condition items with left-to-right logical operator application
///
/// Algorithm:
/// 1. Start with the first item's evaluation result
/// 2. For each subsequent item:
///    - Evaluate the item
///    - Apply the previous item's logical_operator to combine results
/// 3. Continue left-to-right until all items processed
///
/// Example: [A AND, B OR, C AND]
/// - result = eval(A)
/// - result = result AND eval(B)  // Apply A's operator
/// - result = result OR eval(C)   // Apply B's operator
async fn evaluate_condition_items(
    items: &[config::meta::alerts::ConditionItem],
    row: &Map<String, Value>,
) -> bool {
    if items.is_empty() {
        return true;
    }

    // Evaluate with operator precedence: AND before OR (matching SQL semantics)
    // The logicalOperator on an item indicates the operator that comes BEFORE that item

    // First, evaluate all items
    let mut results = Vec::new();
    let mut operators = Vec::new();

    for (i, item) in items.iter().enumerate() {
        results.push(item.evaluate(row).await);
        if i > 0 {
            operators.push(item.logical_operator());
        }
    }

    // Phase 1: Process all AND operations first (higher precedence)
    let mut i = 0;
    while i < operators.len() {
        if matches!(operators[i], config::meta::alerts::LogicalOperator::And) {
            // Combine results[i] AND results[i+1]
            results[i] = results[i] && results[i + 1];
            results.remove(i + 1);
            operators.remove(i);
            // Don't increment i, check same position again
        } else {
            i += 1;
        }
    }

    // Phase 2: Process all OR operations (lower precedence)
    // After phase 1, only OR operators should remain
    let mut result = results[0];
    for res in results.iter().skip(1) {
        result = result || *res;
    }

    result
}

/// Null, or an empty string; a missing column is handled by the callers.
fn is_empty_value(v: &Value) -> bool {
    v.is_null() || matches!(v, Value::String(s) if s.is_empty())
}

/// Walks `segments` into `map`, trying every split point because `_` is both the
/// flattening separator and a legal character inside a key (`meta_alert_count`).
fn descend_segments<'a>(map: &'a Map<String, Value>, segments: &[&str]) -> Option<&'a Value> {
    for take in (1..=segments.len()).rev() {
        let key = segments[..take].join("_");
        let Some(child) = map.get(&key) else {
            continue;
        };
        let rest = &segments[take..];
        if rest.is_empty() {
            return Some(child);
        }
        if let Some(child_map) = child.as_object()
            && let Some(found) = descend_segments(child_map, rest)
        {
            return Some(found);
        }
    }
    None
}

/// Resolves a condition column against a record that may be flattened (`meta_alert_count`,
/// the ingest shape and what the workflow field picker submits) or nested (`meta.alert_count`,
/// the shape a workflow now preserves), so both keep matching the same saved condition.
fn resolve_column<'a>(row: &'a Map<String, Value>, column: &str) -> Option<&'a Value> {
    if let Some(val) = row.get(column) {
        return Some(val);
    }
    let segments: Vec<&str> = column.split(['.', '_']).filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 {
        return None;
    }
    descend_segments(row, &segments)
}

/// Evaluates a single condition against a record
async fn evaluate_condition(
    row: &Map<String, Value>,
    column: &str,
    operator: &Operator,
    condition_value: &Value,
    ignore_case: bool,
) -> bool {
    // this is a special case introduced for draft workflows
    // ideal in other places FE does not allow empty cols,
    // but on BE we do not have specific restrictions, so when col is empty
    // it is UB. Thus we use that for draft workflows and cond always evaluates to true
    if column.is_empty() {
        return true;
    }
    let resolved = resolve_column(row, column);
    match operator {
        Operator::IsNull => return resolved.is_none_or(Value::is_null),
        Operator::IsNotNull => return resolved.is_some_and(|v| !v.is_null()),
        Operator::IsEmpty => return resolved.is_none_or(is_empty_value),
        Operator::IsNotEmpty => return resolved.is_some_and(|v| !is_empty_value(v)),
        _ => {}
    }
    let val: &Value = match resolved {
        Some(val) => val,
        None => {
            return false;
        }
    };
    if let Some(result) = config::meta::alerts::condition_ops::evaluate_extended(
        operator,
        val,
        condition_value,
        ignore_case,
    ) {
        return result;
    }

    match val {
        Value::String(v) => {
            let val = v.as_str();
            let con_val = condition_value.as_str().unwrap_or_default();

            // Handle case-insensitive comparison
            if ignore_case {
                let val_lower = val.to_lowercase();
                let con_val_lower = con_val.to_lowercase();
                match operator {
                    Operator::EqualTo => val_lower == con_val_lower,
                    Operator::NotEqualTo => val_lower != con_val_lower,
                    Operator::GreaterThan => val_lower > con_val_lower,
                    Operator::GreaterThanEquals => val_lower >= con_val_lower,
                    Operator::LessThan => val_lower < con_val_lower,
                    Operator::LessThanEquals => val_lower <= con_val_lower,
                    Operator::Contains => val_lower.contains(&con_val_lower),
                    Operator::NotContains => !val_lower.contains(&con_val_lower),
                    _ => false,
                }
            } else {
                match operator {
                    Operator::EqualTo => val == con_val,
                    Operator::NotEqualTo => val != con_val,
                    Operator::GreaterThan => val > con_val,
                    Operator::GreaterThanEquals => val >= con_val,
                    Operator::LessThan => val < con_val,
                    Operator::LessThanEquals => val <= con_val,
                    Operator::Contains => val.contains(con_val),
                    Operator::NotContains => !val.contains(con_val),
                    _ => false,
                }
            }
        }
        Value::Number(_) => {
            let val = val.as_f64().unwrap_or_default();
            let con_val = if condition_value.is_number() {
                condition_value.as_f64().unwrap_or_default()
            } else {
                condition_value
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .unwrap_or_default()
            };
            match operator {
                Operator::EqualTo => val == con_val,
                Operator::NotEqualTo => val != con_val,
                Operator::GreaterThan => val > con_val,
                Operator::GreaterThanEquals => val >= con_val,
                Operator::LessThan => val < con_val,
                Operator::LessThanEquals => val <= con_val,
                _ => false,
            }
        }
        Value::Bool(v) => {
            let val = *v;
            let con_val = if condition_value.is_boolean() {
                condition_value.as_bool().unwrap_or_default()
            } else {
                condition_value
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .unwrap_or_default()
            };
            match operator {
                Operator::EqualTo => val == con_val,
                Operator::NotEqualTo => val != con_val,
                _ => false,
            }
        }
        _ => false,
    }
}

// Helper function to convert a ConditionItem to SQL
async fn condition_item_to_sql(
    item: &config::meta::alerts::ConditionItem,
    schema: &Schema,
) -> Result<String, anyhow::Error> {
    match item {
        config::meta::alerts::ConditionItem::Condition(v) => {
            // Create a Condition struct to use with build_expr
            let condition = config::meta::alerts::Condition {
                column: v.column.clone(),
                operator: v.operator,
                value: v.value.clone(),
                ignore_case: v.ignore_case.unwrap_or(false),
                case_insensitive: v.case_insensitive,
            };

            let data_type = match schema.field_with_name(&condition.column) {
                Ok(field) => field.data_type(),
                Err(_) => {
                    return Err(anyhow::anyhow!("Column {} not found", condition.column));
                }
            };

            build_expr(&condition, "", data_type)
        }
        config::meta::alerts::ConditionItem::Group {
            conditions,
            logical_operator,
        } => {
            // Recursively handle nested group
            let nested_group = config::meta::alerts::ConditionGroup {
                filter_type: "group".to_string(),
                logical_operator: *logical_operator,
                conditions: conditions.clone(),
            };
            nested_group.to_sql(schema).await
        }
    }
}

pub async fn build_sql(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    query_condition: &QueryCondition,
    conditions: &AlertConditionParams,
) -> Result<String, anyhow::Error> {
    let schema = infra::schema::get(org_id, stream_name, stream_type).await?;
    let where_sql = if conditions.len().await == 0 {
        "".to_string()
    } else {
        format!(
            " WHERE {}",
            conditions
                .to_sql(&schema)
                .await
                .map_err(|err| anyhow::anyhow!(
                    "Error building SQL on stream {stream_name}: {err}"
                ))?
        )
    };
    let Some(agg) = query_condition.aggregation.as_ref() else {
        return Ok(format!("SELECT * FROM \"{stream_name}\" {where_sql}"));
    };
    build_aggregation_sql(stream_name, &schema, agg, &where_sql)
}

pub async fn alert_series_sql(
    alert: &Alert,
    schema: &Schema,
    bucket_secs: i64,
    purpose: AlertSeries<'_>,
) -> Result<String, anyhow::Error> {
    let query = &alert.query_condition;
    let row_filter = match &query.conditions {
        Some(conditions) if conditions.len().await > 0 => Some(conditions.to_sql(schema).await?),
        _ => None,
    };
    let mut value = query
        .aggregation
        .as_ref()
        .map_or_else(|| "COUNT(*)".to_owned(), agg_func_expr);
    let scope = match purpose {
        AlertSeries::Onset => &[],
        AlertSeries::Impact(scope) => scope,
    };
    let mut predicates = scope
        .iter()
        .map(|condition| {
            let field = schema.field_with_name(&condition.column)?;
            build_expr(condition, "", field.data_type())
        })
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(row_filter) = row_filter {
        if matches!(purpose, AlertSeries::Impact(_)) && alert_counts_rows(alert) {
            // Keep observed buckets so a completed minute with zero matches can report zero.
            value = format!("{value} FILTER (WHERE {row_filter})");
        } else {
            predicates.push(format!("({row_filter})"));
        }
    }
    let where_sql = if predicates.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", predicates.join(" AND "))
    };
    Ok(alert_bucket_sql(
        &alert.stream_name,
        &where_sql,
        &value,
        bucket_secs,
    ))
}

pub fn alert_counts_rows(alert: &Alert) -> bool {
    alert
        .query_condition
        .aggregation
        .as_ref()
        .is_none_or(|aggregation| aggregation.function == AggFunction::Count)
}

fn alert_bucket_sql(stream: &str, where_sql: &str, value: &str, bucket_secs: i64) -> String {
    let stream = quote_identifier(stream);
    let interval = if bucket_secs == 60 {
        "1 minute".to_string()
    } else {
        format!("{bucket_secs} seconds")
    };
    format!(
        "SELECT histogram(_timestamp, '{interval}') AS zo_onset_bucket, MIN(_timestamp) AS \
         zo_onset_at, {value} AS zo_onset_value FROM {stream}{where_sql} GROUP BY \
         zo_onset_bucket ORDER BY zo_onset_bucket"
    )
}

/// Only columns of `schema` reach the SQL; any other `group_by`/`having` entry is refused.
fn build_aggregation_sql(
    stream_name: &str,
    schema: &Schema,
    agg: &config::meta::alerts::Aggregation,
    where_sql: &str,
) -> Result<String, anyhow::Error> {
    let having_expr = {
        let data_type = match schema.field_with_name(&agg.having.column) {
            Ok(field) => field.data_type(),
            Err(_) => {
                return Err(anyhow::anyhow!(
                    "Aggregation column {} not found on stream {stream_name}",
                    agg.having.column,
                ));
            }
        };
        build_having_expr(agg, data_type)?
    };

    let func_expr = agg_func_expr(agg);

    let group = agg.group_by.as_deref().unwrap_or(&[]);
    if group.is_empty() {
        return Ok(format!(
            "SELECT {func_expr} AS alert_agg_value, MIN({TIMESTAMP_COL_NAME}) as zo_sql_min_time, MAX({TIMESTAMP_COL_NAME}) AS zo_sql_max_time FROM \"{stream_name}\"{where_sql} HAVING {having_expr}"
        ));
    }
    let cols = quoted_group_by(schema, group)
        .map_err(|column| {
            anyhow::anyhow!("Group by column {column} not found on stream {stream_name}")
        })?
        .join(", ");
    if agg.multi_alert {
        // No HAVING: a group back under the threshold must still be returned to show recovery.
        // Worst-first order keeps the bounded page exact; group columns are the tiebreak.
        let severity_order =
            config::meta::alerts::aggregation_level::severity_order_sql(agg, "alert_agg_value")
                .map_err(|e| anyhow::anyhow!("Invalid aggregation threshold: {e}"))?;
        return Ok(format!(
            "SELECT {cols}, {func_expr} AS alert_agg_value, MIN({TIMESTAMP_COL_NAME}) as zo_sql_min_time, MAX({TIMESTAMP_COL_NAME}) AS zo_sql_max_time FROM \"{stream_name}\"{where_sql} GROUP BY {cols} ORDER BY {severity_order}, {cols}"
        ));
    }
    Ok(format!(
        "SELECT {cols}, {func_expr} AS alert_agg_value, MIN({TIMESTAMP_COL_NAME}) as zo_sql_min_time, MAX({TIMESTAMP_COL_NAME}) AS zo_sql_max_time FROM \"{stream_name}\"{where_sql} GROUP BY {cols} HAVING {having_expr}"
    ))
}

/// The SQL aggregate the alert's `having` compares, over its quoted column.
pub(crate) fn agg_func_expr(agg: &config::meta::alerts::Aggregation) -> String {
    let col = quote_identifier(&agg.having.column);
    match agg.function {
        AggFunction::Avg => format!("AVG({col})"),
        AggFunction::Max => format!("MAX({col})"),
        AggFunction::Min => format!("MIN({col})"),
        AggFunction::Sum => format!("SUM({col})"),
        AggFunction::Count => format!("COUNT({col})"),
        AggFunction::Median => format!("MEDIAN({col})"),
        AggFunction::P50 => format!("approx_percentile_cont(0.5) WITHIN GROUP (ORDER BY {col})"),
        AggFunction::P75 => format!("approx_percentile_cont(0.75) WITHIN GROUP (ORDER BY {col})"),
        AggFunction::P90 => format!("approx_percentile_cont(0.9) WITHIN GROUP (ORDER BY {col})"),
        AggFunction::P95 => format!("approx_percentile_cont(0.95) WITHIN GROUP (ORDER BY {col})"),
        AggFunction::P99 => format!("approx_percentile_cont(0.99) WITHIN GROUP (ORDER BY {col})"),
    }
}

/// Quoted, escaped identifiers; `Err` carries the first entry that is not a column of `schema`.
fn quoted_group_by(schema: &Schema, group_by: &[String]) -> Result<Vec<String>, String> {
    group_by
        .iter()
        .map(|col| match schema.field_with_name(col) {
            Ok(_) => Ok(quote_identifier(col)),
            Err(_) => Err(col.clone()),
        })
        .collect()
}

/// `HAVING` clause filtering the `alert_agg_value` aggregate.
///
/// `column_type` is the type of the source column as stored in the schema; the
/// comparison itself runs against [`having_data_type`].
fn build_having_expr(
    agg: &config::meta::alerts::Aggregation,
    column_type: &DataType,
) -> Result<String, anyhow::Error> {
    // Widen the clause to the LESS severe of the critical and warning
    // thresholds, so every group that could be warning-or-worse comes back and
    // Rust classifies each one. Filtering on the critical threshold would drop
    // the entire warning band inside the database, where nothing downstream
    // could recover it. With no warning threshold this widens to critical,
    // leaving the clause unchanged.
    let filter_value = config::meta::alerts::aggregation_level::having_filter_value(agg)
        .map_err(|e| anyhow::anyhow!("Invalid aggregation threshold: {e}"))?;
    let widened = Condition {
        // The widened threshold is an f64, but `json!(1.0_f64)` serializes as
        // `1.0` and never `1`. An integral threshold has to stay an integer:
        // a string comparison would otherwise quote it as '1.0' rather than
        // the '1' the alert was saved with (#13786).
        value: if filter_value.fract() == 0.0 && filter_value.abs() < i64::MAX as f64 {
            serde_json::json!(filter_value as i64)
        } else {
            serde_json::json!(filter_value)
        },
        ..agg.having.clone()
    };
    build_expr(
        &widened,
        "alert_agg_value",
        &having_data_type(&agg.function, column_type),
    )
}

/// Type the `HAVING` comparison is built for: the aggregate's OUTPUT type, not
/// the source column's.
///
/// `COUNT("host")` is Int64 even when `host` is Utf8, so typing the comparison
/// from the column emits a quoted `'1'` literal that DataFusion then has to cast
/// back to Int64 — and fails on anything non-integral (#13786). `MIN`/`MAX`/
/// `SUM` do return their input type, so those keep the column's.
fn having_data_type(func: &AggFunction, column_type: &DataType) -> DataType {
    match func {
        AggFunction::Count => DataType::Int64,
        AggFunction::Avg
        | AggFunction::Median
        | AggFunction::P50
        | AggFunction::P75
        | AggFunction::P90
        | AggFunction::P95
        | AggFunction::P99 => DataType::Float64,
        AggFunction::Min | AggFunction::Max | AggFunction::Sum => column_type.clone(),
    }
}

fn build_expr(
    cond: &Condition,
    field_alias: &str,
    field_type: &DataType,
) -> Result<String, anyhow::Error> {
    let field_alias = quote_identifier(if field_alias.is_empty() {
        cond.column.as_str()
    } else {
        field_alias
    });
    // Null/empty checks take no value. On non-string columns "empty" can only
    // mean null, so the empty checks degrade to the null checks there.
    let is_string_type = matches!(
        field_type,
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
    );
    match cond.operator {
        Operator::IsNull => return Ok(format!("{field_alias} IS NULL")),
        Operator::IsNotNull => return Ok(format!("{field_alias} IS NOT NULL")),
        Operator::IsEmpty => {
            return Ok(if is_string_type {
                format!("({field_alias} IS NULL OR {field_alias} = '')")
            } else {
                format!("{field_alias} IS NULL")
            });
        }
        Operator::IsNotEmpty => {
            return Ok(if is_string_type {
                format!("({field_alias} IS NOT NULL AND {field_alias} != '')")
            } else {
                format!("{field_alias} IS NOT NULL")
            });
        }
        _ => {}
    }
    if cond.operator.is_extended() {
        return build_extended_expr(cond, &field_alias, field_type, is_string_type);
    }
    if cond.is_case_insensitive() && is_string_type {
        return build_case_insensitive_expr(cond, &field_alias, field_type);
    }
    let expr = match field_type {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            let val = if cond.value.is_string() {
                cond.value.as_str().unwrap_or_default().to_string()
            } else {
                cond.value.to_string()
            };
            let quoted = quote_sql_string(&val);
            match cond.operator {
                Operator::EqualTo => format!("{field_alias} = {quoted}"),
                Operator::NotEqualTo => format!("{field_alias} != {quoted}"),
                Operator::GreaterThan => format!("{field_alias} > {quoted}"),
                Operator::GreaterThanEquals => format!("{field_alias} >= {quoted}"),
                Operator::LessThan => format!("{field_alias} < {quoted}"),
                Operator::LessThanEquals => format!("{field_alias} <= {quoted}"),
                Operator::Contains => format!("str_match({field_alias}, {quoted})"),
                Operator::NotContains => {
                    format!(
                        "{field_alias} NOT LIKE {}",
                        quote_like_pattern("%", &val, "%")
                    )
                }
                // Null checks returned above; keep the dead arm panic-free.
                _ => {
                    return Err(anyhow::anyhow!(
                        "Column {} has data_type [{field_type}] and it does not supported operator [{:?}]",
                        cond.column,
                        cond.operator
                    ));
                }
            }
        }
        DataType::Int16 | DataType::Int32 | DataType::Int64 => {
            let val = if cond.value.is_number() {
                // `as_i64` returns None for a fractional number AND for an
                // integral one that was serialized as a float (`1.0`). Falling
                // back to the f64 keeps the comparison the user asked for
                // instead of silently defaulting the threshold to 0; DataFusion
                // coerces Int64 against a float literal. Display of an integral
                // f64 drops the `.0`, so `1.0` still renders as `1`.
                match cond.value.as_i64() {
                    Some(v) => v.to_string(),
                    None => cond
                        .value
                        .as_f64()
                        .ok_or_else(|| {
                            anyhow::anyhow!(
                                "Column [{}] dataType is [{field_type}] but value is [{}]",
                                cond.column,
                                cond.value,
                            )
                        })?
                        .to_string(),
                }
            } else {
                cond.value
                    .as_str()
                    .unwrap_or_default()
                    .parse::<i64>()
                    .map_err(|e| {
                        anyhow::anyhow!(
                            "Column [{}] dataType is [{field_type}] but value is [{}], err: {e}",
                            cond.column,
                            cond.value,
                        )
                    })?
                    .to_string()
            };
            match cond.operator {
                Operator::EqualTo => format!("{field_alias} = {val}"),
                Operator::NotEqualTo => format!("{field_alias} != {val}"),
                Operator::GreaterThan => format!("{field_alias} > {val}"),
                Operator::GreaterThanEquals => {
                    format!("{field_alias} >= {val}")
                }
                Operator::LessThan => format!("{field_alias} < {val}"),
                Operator::LessThanEquals => {
                    format!("{field_alias} <= {val}")
                }
                _ => {
                    return Err(anyhow::anyhow!(
                        "Column {} has data_type [{field_type}] and it does not supported operator [{:?}]",
                        cond.column,
                        cond.operator
                    ));
                }
            }
        }
        DataType::Float32 | DataType::Float64 => {
            let val = if cond.value.is_number() {
                cond.value.as_f64().unwrap_or_default()
            } else {
                cond.value
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .map_err(|e| {
                        anyhow::anyhow!(
                            "Column [{}] dataType is [{field_type}] but value is [{}], err: {e}",
                            cond.column,
                            cond.value,
                        )
                    })?
            };
            match cond.operator {
                Operator::EqualTo => format!("{field_alias} = {val}"),
                Operator::NotEqualTo => format!("{field_alias} != {val}"),
                Operator::GreaterThan => format!("{field_alias} > {val}"),
                Operator::GreaterThanEquals => {
                    format!("{field_alias} >= {val}")
                }
                Operator::LessThan => format!("{field_alias} < {val}"),
                Operator::LessThanEquals => {
                    format!("{field_alias} <= {val}")
                }
                _ => {
                    return Err(anyhow::anyhow!(
                        "Column {} has data_type [{field_type}] and it does not supported operator [{:?}]",
                        cond.column,
                        cond.operator
                    ));
                }
            }
        }
        DataType::Boolean => {
            let val = if cond.value.is_boolean() {
                cond.value.as_bool().unwrap_or_default()
            } else {
                cond.value
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .map_err(|e| {
                        anyhow::anyhow!(
                            "Column [{}] dataType is [{field_type}] but value is [{}], err: {e}",
                            cond.column,
                            cond.value,
                        )
                    })?
            };
            match cond.operator {
                Operator::EqualTo => format!("{field_alias} = {val}"),
                Operator::NotEqualTo => format!("{field_alias} != {val}"),
                _ => {
                    return Err(anyhow::anyhow!(
                        "Column {} has data_type [{field_type}] and it does not supported operator [{:?}]",
                        cond.column,
                        cond.operator
                    ));
                }
            }
        }
        _ => {
            return Err(anyhow::anyhow!(
                "Column {} has data_type [{field_type}] and it does not supported by alert, if you think this is a bug please report it to us",
                cond.column,
            ));
        }
    };
    Ok(expr)
}

/// Case-folded string comparison for `case_insensitive`; legacy `ignore_case` never reaches SQL.
fn build_case_insensitive_expr(
    cond: &Condition,
    field_alias: &str,
    field_type: &DataType,
) -> Result<String, anyhow::Error> {
    let raw = if cond.value.is_string() {
        cond.value.as_str().unwrap_or_default().to_string()
    } else {
        cond.value.to_string()
    };
    let lowered = quote_sql_string(&raw.to_lowercase());
    let op = match cond.operator {
        Operator::EqualTo => "=",
        Operator::NotEqualTo => "!=",
        Operator::GreaterThan => ">",
        Operator::GreaterThanEquals => ">=",
        Operator::LessThan => "<",
        Operator::LessThanEquals => "<=",
        Operator::Contains => {
            return Ok(format!(
                "str_match_ignore_case({field_alias}, {})",
                quote_sql_string(&raw)
            ));
        }
        // NOT LIKE keeps the NULL-row semantics of the case-sensitive not_contains.
        Operator::NotContains => {
            return Ok(format!(
                "lower({field_alias}) NOT LIKE {}",
                quote_like_pattern("%", &raw.to_lowercase(), "%")
            ));
        }
        _ => return Err(unsupported_operator(cond, field_type)),
    };
    Ok(format!("lower({field_alias}) {op} {lowered}"))
}

/// SQL for `in`, `not_in`, `starts_with`, `ends_with`, `re_match` and `re_not_match`.
fn build_extended_expr(
    cond: &Condition,
    field_alias: &str,
    field_type: &DataType,
    is_string_type: bool,
) -> Result<String, anyhow::Error> {
    let fold = cond.is_case_insensitive() && is_string_type;
    let column = if fold {
        format!("lower({field_alias})")
    } else {
        field_alias.to_string()
    };
    match cond.operator {
        Operator::In | Operator::NotIn => {
            let items = config::meta::alerts::condition_ops::list_values(&cond.value);
            if items.is_empty() {
                return Err(anyhow::anyhow!(
                    "Column {} needs at least one value for operator [{}]",
                    cond.column,
                    cond.operator
                ));
            }
            let literals = items
                .iter()
                .map(|item| sql_list_literal(cond, item, field_type, fold))
                .collect::<Result<Vec<_>, _>>()?
                .join(", ");
            let keyword = if matches!(cond.operator, Operator::In) {
                "IN"
            } else {
                "NOT IN"
            };
            Ok(format!("{column} {keyword} ({literals})"))
        }
        Operator::StartsWith | Operator::EndsWith if is_string_type => {
            let needle = scalar_sql_text(&cond.value);
            let needle = if fold { needle.to_lowercase() } else { needle };
            Ok(if matches!(cond.operator, Operator::StartsWith) {
                format!("{column} LIKE {}", quote_like_pattern("", &needle, "%"))
            } else {
                format!("{column} LIKE {}", quote_like_pattern("%", &needle, ""))
            })
        }
        Operator::ReMatch | Operator::ReNotMatch if is_string_type => {
            let pattern = cond.value.as_str().unwrap_or_default();
            let pattern = if cond.is_case_insensitive() {
                format!("(?i){pattern}")
            } else {
                pattern.to_string()
            };
            // Not the re_match UDF: it strips escapes like `\b`, unlike in-memory evaluation.
            let negation = if matches!(cond.operator, Operator::ReMatch) {
                ""
            } else {
                "NOT "
            };
            Ok(format!(
                "{negation}regexp_like({field_alias}, {})",
                quote_sql_string(&pattern)
            ))
        }
        _ => Err(unsupported_operator(cond, field_type)),
    }
}

/// One `IN (...)` item typed for the column, parsed the same way as the `=` operand.
fn sql_list_literal(
    cond: &Condition,
    item: &Value,
    field_type: &DataType,
    fold: bool,
) -> Result<String, anyhow::Error> {
    let invalid = || {
        anyhow::anyhow!(
            "Column [{}] dataType is [{field_type}] but value is [{item}]",
            cond.column
        )
    };
    match field_type {
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
            if !(item.is_string() || item.is_number() || item.is_boolean()) {
                return Err(invalid());
            }
            let text = scalar_sql_text(item);
            let text = if fold { text.to_lowercase() } else { text };
            Ok(quote_sql_string(&text))
        }
        DataType::Int16 | DataType::Int32 | DataType::Int64 => match item {
            Value::Number(n) => match n.as_i64() {
                Some(v) => Ok(v.to_string()),
                None => n.as_f64().map(|v| v.to_string()).ok_or_else(invalid),
            },
            Value::String(s) => {
                let s = s.trim();
                match s.parse::<i64>() {
                    Ok(v) => Ok(v.to_string()),
                    Err(_) => s
                        .parse::<f64>()
                        .ok()
                        .filter(|v| v.is_finite())
                        .map(|v| v.to_string())
                        .ok_or_else(invalid),
                }
            }
            _ => Err(invalid()),
        },
        DataType::Float32 | DataType::Float64 => match item {
            Value::Number(n) => n.as_f64().map(|v| v.to_string()).ok_or_else(invalid),
            Value::String(s) => s
                .trim()
                .parse::<f64>()
                .map(|v| v.to_string())
                .map_err(|_| invalid()),
            _ => Err(invalid()),
        },
        DataType::Boolean => match item {
            Value::Bool(b) => Ok(b.to_string()),
            Value::String(s) => s
                .parse::<bool>()
                .map(|b| b.to_string())
                .map_err(|_| invalid()),
            _ => Err(invalid()),
        },
        _ => Err(unsupported_operator(cond, field_type)),
    }
}

fn scalar_sql_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn unsupported_operator(cond: &Condition, field_type: &DataType) -> anyhow::Error {
    anyhow::anyhow!(
        "Column {} has data_type [{field_type}] and it does not supported operator [{:?}]",
        cond.column,
        cond.operator
    )
}

#[cfg(test)]
mod tests {
    use arrow::{array::StringArray, record_batch::RecordBatch};
    use arrow_schema::{DataType, Field, Schema};
    use config::{
        meta::alerts::{
            Aggregation, ConditionGroup, ConditionItem, ConditionItemCondition, LogicalOperator,
            Operator,
        },
        utils::json::Value,
    };
    use datafusion::{datasource::MemTable, prelude::SessionContext};
    use sqlparser::{dialect::PostgreSqlDialect, parser::Parser};

    use super::*;

    #[test]
    fn recovery_raw_promql_preserves_healthy_samples_and_probe_labels() {
        use config::meta::promql::value::{LabelsExt, RangeValue};

        let mut labels = Labels::new();
        labels.set("zo_recovery_probe", "volume");
        let rows = raw_promql_rows(PromValue::Range(RangeValue {
            labels,
            samples: vec![
                Sample {
                    timestamp: 60_000_000,
                    value: 0.0,
                },
                Sample {
                    timestamp: 120_000_000,
                    value: 2.0,
                },
            ],
            ..Default::default()
        }))
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["value"].as_f64(), Some(0.0));
        assert_eq!(rows[1]["_timestamp"].as_i64(), Some(120_000_000));
        assert_eq!(rows[1]["zo_recovery_probe"].as_str(), Some("volume"));
    }

    #[test]
    fn a_count_from_a_partial_response_is_refused_unless_its_errors_are_permissible() {
        let resp = |is_partial: bool, function_error: &[&str], hits: Vec<Value>| {
            config::meta::search::Response {
                took: 7,
                hits,
                is_partial,
                function_error: function_error.iter().map(|e| e.to_string()).collect(),
                ..Default::default()
            }
        };
        let counted = || vec![serde_json::json!({ "zo_alert_count": 3 })];
        let cases = [
            ("complete", resp(false, &[], counted()), Some((3.0, 7))),
            (
                "permissible partial",
                resp(true, &[search::CAPPED_RESULTS_MSG], counted()),
                Some((3.0, 7)),
            ),
            (
                "node failed",
                resp(true, &["node ingester-2 returned 503"], counted()),
                None,
            ),
            ("missing column", resp(false, &[], vec![]), None),
        ];
        for (name, resp, expected) in cases {
            assert_eq!(alert_count(resp).ok(), expected, "{name}");
        }
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_simple() {
        // Create a simple schema
        let schema = Schema::new(vec![
            Field::new("level", DataType::Utf8, false),
            Field::new("service", DataType::Utf8, false),
        ]);

        // Create a simple condition group: level = 'error' AND service = 'api'
        // Remember: the logicalOperator on an item comes BEFORE that item
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first item)
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "service".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("api".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // AND before this item
                }),
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Should produce: ("level" = 'error' AND "service" = 'api')
        assert_eq!(sql, "(\"level\" = 'error' AND \"service\" = 'api')");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_with_or() {
        let schema = Schema::new(vec![
            Field::new("level", DataType::Utf8, false),
            Field::new("status", DataType::Utf8, false),
        ]);

        // Create condition group: level = 'error' OR status = 'critical'
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first item)
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "status".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("critical".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::Or, // OR before this item
                }),
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Should produce: ("level" = 'error' OR "status" = 'critical')
        assert_eq!(sql, "(\"level\" = 'error' OR \"status\" = 'critical')");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_escapes_apostrophe() {
        let schema = Schema::new(vec![Field::new("k8s_cluster", DataType::Utf8, false)]);

        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "k8s_cluster".to_string(),
                operator: Operator::EqualTo,
                value: Value::String("it's production".to_string()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // A bare apostrophe must be doubled, not passed through raw, or the
        // generated SQL string literal terminates early and fails to parse.
        assert_eq!(sql, "(\"k8s_cluster\" = 'it''s production')");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_nested_groups() {
        let schema = Schema::new(vec![
            Field::new("level", DataType::Utf8, false),
            Field::new("service", DataType::Utf8, false),
            Field::new("status", DataType::Utf8, false),
        ]);

        // Create nested condition group:
        // level = 'error' AND (service = 'api' OR service = 'web')
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first item)
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::And, // AND before this group
                    conditions: vec![
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "service".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("api".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And, /* Not used (first item in
                                                                     * group) */
                        }),
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "service".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("web".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::Or, // OR before this item
                        }),
                    ],
                },
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Exact SQL match for nested group:
        // level = 'error' AND (service = 'api' OR service = 'web')
        assert_eq!(
            sql,
            "(\"level\" = 'error' AND (\"service\" = 'api' OR \"service\" = 'web'))"
        );
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_numeric_conditions() {
        let schema = Schema::new(vec![
            Field::new("count", DataType::Int64, false),
            Field::new("temperature", DataType::Float64, false),
        ]);

        // Create condition group: count > 100 AND temperature >= 50.5
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "count".to_string(),
                    operator: Operator::GreaterThan,
                    value: Value::Number(serde_json::Number::from(100)),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first item)
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "temperature".to_string(),
                    operator: Operator::GreaterThanEquals,
                    value: Value::Number(serde_json::Number::from_f64(50.5).unwrap()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // AND before this item
                }),
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Should produce: ("count" > 100 AND "temperature" >= 50.5)
        assert_eq!(sql, "(\"count\" > 100 AND \"temperature\" >= 50.5)");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_contains_operator() {
        let schema = Schema::new(vec![Field::new("message", DataType::Utf8, false)]);

        // Create condition group with Contains operator
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "message".to_string(),
                operator: Operator::Contains,
                value: Value::String("error".to_string()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Contains should generate str_match function
        assert_eq!(sql, "(str_match(\"message\", 'error'))");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_empty_conditions() {
        let schema = Schema::new(Vec::<Field>::new());

        // Empty condition group should return empty string
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();
        assert_eq!(sql, "");
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_mixed_and_or_same_level() {
        let schema = Schema::new(vec![
            Field::new("level", DataType::Utf8, false),
            Field::new("status", DataType::Utf8, false),
            Field::new("service", DataType::Utf8, false),
        ]);

        // Create condition group with mixed operators at same level:
        // level = 'error' AND status = 'active' OR service = 'api'
        // This tests left-to-right evaluation: (level = 'error' AND status = 'active') OR service =
        // 'api'
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "level".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("error".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first item)
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "status".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("active".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // AND before this item
                }),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "service".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("api".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::Or, // OR before this item
                }),
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();

        // Verify evaluation with operator precedence (AND before OR)
        // level = 'error' AND status = 'active' OR service = 'api'
        // SQL operator precedence will parse this as: (level = 'error' AND status = 'active') OR
        // service = 'api'
        assert_eq!(
            sql,
            "(\"level\" = 'error' AND \"status\" = 'active' OR \"service\" = 'api')"
        );
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_missing_column() {
        let schema = Schema::new(vec![Field::new("level", DataType::Utf8, false)]);

        // Reference non-existent column
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "nonexistent".to_string(),
                operator: Operator::EqualTo,
                value: Value::String("error".to_string()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };

        let result = condition_group.to_sql(&schema).await;

        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Column nonexistent not found")
        );
    }

    #[tokio::test]
    async fn test_condition_group_evaluate_complex() {
        use config::utils::json::json;

        use crate::alerts::ConditionGroupExt;

        // Test the condition: kubernetes_docker_id = 'test' OR (kubernetes_container_image = 'test'
        // AND kubernetes_host = 'test2') With proper Group logic structure
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_docker_id".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Ignored because next is Group
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::Or, // OR before this group
                    conditions: vec![
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "kubernetes_container_image".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("test".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And,
                        }),
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "kubernetes_host".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("test2".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And,
                        }),
                    ],
                },
            ],
        };

        // Test case 1: Data that should NOT pass (none of the conditions match)
        let test_data_fail = json!({
            "kubernetes_docker_id": "tes123t",
            "kubernetes_container_image": "test1234",
            "kubernetes_host": "test2",
            "log": "request id : camelcase"
        });
        let result = condition_group
            .evaluate(test_data_fail.as_object().unwrap())
            .await;
        assert!(
            !result,
            "Should NOT pass: kubernetes_docker_id doesn't match, and kubernetes_container_image doesn't match"
        );

        // Test case 2: Data that should pass (first condition matches)
        let test_data_pass1 = json!({
            "kubernetes_docker_id": "test",
            "kubernetes_container_image": "anything",
            "kubernetes_host": "anything"
        });
        let result = condition_group
            .evaluate(test_data_pass1.as_object().unwrap())
            .await;
        assert!(
            result,
            "Should pass: first condition matches (kubernetes_docker_id = 'test')"
        );

        // Test case 3: Data that should pass (nested group matches)
        let test_data_pass2 = json!({
            "kubernetes_docker_id": "something_else",
            "kubernetes_container_image": "test",
            "kubernetes_host": "test2"
        });
        let result = condition_group
            .evaluate(test_data_pass2.as_object().unwrap())
            .await;
        assert!(
            result,
            "Should pass: nested group matches (kubernetes_container_image = 'test' AND kubernetes_host = 'test2')"
        );

        // Test case 4: Data that should NOT pass (only one condition in nested group matches)
        let test_data_fail2 = json!({
            "kubernetes_docker_id": "something_else",
            "kubernetes_container_image": "test",
            "kubernetes_host": "wrong_host"
        });
        let result = condition_group
            .evaluate(test_data_fail2.as_object().unwrap())
            .await;
        assert!(
            !result,
            "Should NOT pass: only kubernetes_container_image matches, but kubernetes_host doesn't"
        );
    }

    #[tokio::test]
    async fn test_condition_group_evaluate_with_nested_group() {
        use config::utils::json::json;

        use crate::alerts::ConditionGroupExt;

        // Test evaluation with nested group: kubernetes_docker_id = 'test' OR
        // (kubernetes_container_image = 'test' AND kubernetes_host = 'test2') Structure:
        // - kubernetes_docker_id = 'test' [OR with next]
        // - A group containing: (kubernetes_container_image = 'test' AND kubernetes_host = 'test2')

        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_docker_id".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::Or, // OR with next item
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::And, // AND inside the group
                    conditions: vec![
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "kubernetes_container_image".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("test".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And, // AND with next in group
                        }),
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "kubernetes_host".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("test2".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And,
                        }),
                    ],
                },
            ],
        };

        // Test with the data from the conversation
        let test_data = json!({
            "kubernetes_docker_id": "tes123t",
            "kubernetes_container_image": "test1234",
            "kubernetes_host": "test2"
        });

        let result = condition_group
            .evaluate(test_data.as_object().unwrap())
            .await;

        // Evaluation: kubernetes_docker_id = 'test' OR (kubernetes_container_image = 'test' AND
        // kubernetes_host = 'test2') = FALSE OR (FALSE AND TRUE)
        // = FALSE OR FALSE
        // = FALSE
        assert!(
            !result,
            "Should NOT PASS: kubernetes_docker_id doesn't match, and in the group only kubernetes_host matches (need both)"
        );

        println!("Test data: {:?}", test_data);
        println!("Evaluation result: {} (should be false)", result);
    }

    #[tokio::test]
    async fn test_condition_group_to_sql_complex_with_nested_group() {
        use crate::alerts::ConditionGroupExt;

        let schema = Schema::new(vec![
            Field::new("kubernetes_docker_id", DataType::Utf8, false),
            Field::new("kubernetes_container_image", DataType::Utf8, false),
            Field::new("kubernetes_host", DataType::Utf8, false),
        ]);

        // Test SQL generation with nested group and mixed operators
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_docker_id".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::Or,
                    conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                        column: "kubernetes_container_image".to_string(),
                        operator: Operator::EqualTo,
                        value: Value::String("test".to_string()),
                        ignore_case: None,
                        case_insensitive: None,
                        logical_operator: LogicalOperator::And,
                    })],
                },
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_host".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test2".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
            ],
        };

        let sql = condition_group.to_sql(&schema).await.unwrap();
        println!("Generated SQL: {}", sql);

        // Verify the generated SQL has correct operator placement
        assert!(sql.contains("OR") && sql.contains("AND"));
    }

    #[tokio::test]
    async fn test_condition_group_evaluate_operator_precedence() {
        use config::utils::json::json;

        use crate::alerts::ConditionGroupExt;

        // Test operator precedence: A OR (B) AND C should evaluate as A OR ((B) AND C)
        // Structure: kubernetes_docker_id = 'test' OR (kubernetes_container_image = 'test') AND
        // kubernetes_host = 'test2'
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_docker_id".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::Or,
                    conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                        column: "kubernetes_container_image".to_string(),
                        operator: Operator::EqualTo,
                        value: Value::String("test".to_string()),
                        ignore_case: None,
                        case_insensitive: None,
                        logical_operator: LogicalOperator::And,
                    })],
                },
                ConditionItem::Condition(ConditionItemCondition {
                    column: "kubernetes_host".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("test2".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And,
                }),
            ],
        };

        // Test with the data from the conversation - should NOT pass
        let test_data_fail = json!({
            "kubernetes_docker_id": "tes123t",
            "kubernetes_container_image": "test1234",
            "kubernetes_host": "test2"
        });

        let result = condition_group
            .evaluate(test_data_fail.as_object().unwrap())
            .await;

        // With the fix:
        // - Between Item0 and Group: use Group's operator = OR
        // - kubernetes_docker_id = 'test' -> false
        // - Group (kubernetes_container_image = 'test') -> false
        // - result = false OR false = false
        //
        // Wait, we still need to process Item2 (kubernetes_host)...
        // Let me trace through:
        // - i=0: result = kubernetes_docker_id = 'test' = false next = Group =
        //   kubernetes_container_image = 'test' = false operator = Group's OR result = false OR
        //   false = false
        // - i=1: result = false (from above) next = kubernetes_host = 'test2' = true operator =
        //   Group.conditions[0].logicalOperator = AND result = false AND true = false
        //
        // Hmm, this gives false, but we need to think about what the Group's internal condition's
        // operator means...

        println!("Test data: {:?}", test_data_fail);
        println!("Evaluation result: {} (should be false)", result);

        assert!(!result, "Should NOT PASS: neither condition matches");

        // Test case where kubernetes_docker_id matches (should PASS with OR precedence)
        let test_data_docker_id_matches = json!({
            "kubernetes_docker_id": "test",
            "kubernetes_container_image": "wrong",
            "kubernetes_host": "wrong"
        });

        let result2 = condition_group
            .evaluate(test_data_docker_id_matches.as_object().unwrap())
            .await;

        println!("\nTest with docker_id matching:");
        println!("Test data: {:?}", test_data_docker_id_matches);
        println!("Evaluation result: {} (should be true)", result2);

        // SQL: (kubernetes_docker_id = 'test' OR (kubernetes_container_image = 'test' AND
        // kubernetes_host = 'test2')) = (TRUE OR (FALSE AND FALSE)) = TRUE
        assert!(result2, "Should PASS when kubernetes_docker_id matches");
    }

    #[tokio::test]
    async fn test_deeply_nested_groups_with_precedence() {
        use config::utils::json::json;

        use crate::alerts::ConditionGroupExt;

        // Complex nested structure: A OR (B AND C OR (D AND E)) AND F
        // This tests: nested groups + operator precedence at multiple levels
        let condition_group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![
                ConditionItem::Condition(ConditionItemCondition {
                    column: "A".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("match".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // Not used (first)
                }),
                ConditionItem::Group {
                    logical_operator: LogicalOperator::Or, // OR before this group
                    conditions: vec![
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "B".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("match".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And, // Not used (first in group)
                        }),
                        ConditionItem::Condition(ConditionItemCondition {
                            column: "C".to_string(),
                            operator: Operator::EqualTo,
                            value: Value::String("match".to_string()),
                            ignore_case: None,
                            case_insensitive: None,
                            logical_operator: LogicalOperator::And, // AND before this
                        }),
                        ConditionItem::Group {
                            logical_operator: LogicalOperator::Or, // OR before this nested group
                            conditions: vec![
                                ConditionItem::Condition(ConditionItemCondition {
                                    column: "D".to_string(),
                                    operator: Operator::EqualTo,
                                    value: Value::String("match".to_string()),
                                    ignore_case: None,
                                    case_insensitive: None,
                                    logical_operator: LogicalOperator::And,
                                }),
                                ConditionItem::Condition(ConditionItemCondition {
                                    column: "E".to_string(),
                                    operator: Operator::EqualTo,
                                    value: Value::String("match".to_string()),
                                    ignore_case: None,
                                    case_insensitive: None,
                                    logical_operator: LogicalOperator::And, // AND before this
                                }),
                            ],
                        },
                    ],
                },
                ConditionItem::Condition(ConditionItemCondition {
                    column: "F".to_string(),
                    operator: Operator::EqualTo,
                    value: Value::String("match".to_string()),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::And, // AND before this
                }),
            ],
        };

        // Test case 1: Only A matches
        // A OR (B AND C OR (D AND E)) AND F
        // = TRUE OR (FALSE AND FALSE OR (FALSE AND FALSE)) AND FALSE
        // = TRUE OR (FALSE OR FALSE) AND FALSE
        // = TRUE OR FALSE AND FALSE
        // With precedence: TRUE OR (FALSE AND FALSE)
        // = TRUE OR FALSE = TRUE ✓
        let test1 = json!({"A": "match", "B": "no", "C": "no", "D": "no", "E": "no", "F": "no"});
        assert!(
            condition_group.evaluate(test1.as_object().unwrap()).await,
            "Should PASS: A matches, and there's OR before the group"
        );

        // Test case 2: D and E match (inner nested group), and F matches
        // A OR (B AND C OR (D AND E)) AND F
        // = FALSE OR (FALSE AND FALSE OR (TRUE AND TRUE)) AND TRUE
        // = FALSE OR (FALSE OR TRUE) AND TRUE
        // = FALSE OR TRUE AND TRUE
        // With precedence: FALSE OR (TRUE AND TRUE)
        // = FALSE OR TRUE = TRUE ✓
        let test2 =
            json!({"A": "no", "B": "no", "C": "no", "D": "match", "E": "match", "F": "match"});
        assert!(
            condition_group.evaluate(test2.as_object().unwrap()).await,
            "Should PASS: Inner nested group (D AND E) matches, plus F matches"
        );

        // Test case 3: B and C match, and F matches
        // A OR (B AND C OR (D AND E)) AND F
        // = FALSE OR (TRUE AND TRUE OR (FALSE AND FALSE)) AND TRUE
        // = FALSE OR (TRUE OR FALSE) AND TRUE
        // = FALSE OR TRUE AND TRUE
        // With precedence: FALSE OR (TRUE AND TRUE)
        // = FALSE OR TRUE = TRUE ✓
        let test3 =
            json!({"A": "no", "B": "match", "C": "match", "D": "no", "E": "no", "F": "match"});
        assert!(
            condition_group.evaluate(test3.as_object().unwrap()).await,
            "Should PASS: B AND C match, plus F matches"
        );

        // Test case 4: Only F matches (should fail)
        // A OR (B AND C OR (D AND E)) AND F
        // = FALSE OR (FALSE AND FALSE OR (FALSE AND FALSE)) AND TRUE
        // = FALSE OR (FALSE OR FALSE) AND TRUE
        // = FALSE OR FALSE AND TRUE
        // With precedence: FALSE OR (FALSE AND TRUE)
        // = FALSE OR FALSE = FALSE ✓
        let test4 = json!({"A": "no", "B": "no", "C": "no", "D": "no", "E": "no", "F": "match"});
        assert!(
            !condition_group.evaluate(test4.as_object().unwrap()).await,
            "Should FAIL: Only F matches, but the OR part fails"
        );

        println!("✓ All deeply nested group tests with operator precedence passed!");
    }

    #[tokio::test]
    async fn test_condition_evaluate_null_operators() {
        use config::utils::json::json;

        let is_null = make_cond("err", Operator::IsNull, Value::String(String::new()));
        let is_not_null = make_cond("err", Operator::IsNotNull, Value::String(String::new()));

        let missing = json!({"other": 1});
        let null_val = json!({"err": null});
        let present = json!({"err": "boom"});

        assert!(is_null.evaluate(missing.as_object().unwrap()).await);
        assert!(is_null.evaluate(null_val.as_object().unwrap()).await);
        assert!(!is_null.evaluate(present.as_object().unwrap()).await);

        assert!(!is_not_null.evaluate(missing.as_object().unwrap()).await);
        assert!(!is_not_null.evaluate(null_val.as_object().unwrap()).await);
        assert!(is_not_null.evaluate(present.as_object().unwrap()).await);
    }

    #[tokio::test]
    async fn test_condition_evaluate_empty_operators() {
        use config::utils::json::json;

        let is_empty = make_cond("input", Operator::IsEmpty, Value::String(String::new()));
        let is_not_empty = make_cond("input", Operator::IsNotEmpty, Value::String(String::new()));

        let missing = json!({"other": 1});
        let null_val = json!({"input": null});
        let empty_str = json!({"input": ""});
        let present = json!({"input": "hello"});
        let number = json!({"input": 0});

        assert!(is_empty.evaluate(missing.as_object().unwrap()).await);
        assert!(is_empty.evaluate(null_val.as_object().unwrap()).await);
        assert!(is_empty.evaluate(empty_str.as_object().unwrap()).await);
        assert!(!is_empty.evaluate(present.as_object().unwrap()).await);
        assert!(!is_empty.evaluate(number.as_object().unwrap()).await);

        assert!(!is_not_empty.evaluate(missing.as_object().unwrap()).await);
        assert!(!is_not_empty.evaluate(null_val.as_object().unwrap()).await);
        assert!(!is_not_empty.evaluate(empty_str.as_object().unwrap()).await);
        assert!(is_not_empty.evaluate(present.as_object().unwrap()).await);
        assert!(is_not_empty.evaluate(number.as_object().unwrap()).await);
    }

    #[tokio::test]
    async fn test_condition_group_empty_operators() {
        use config::utils::json::json;

        let schema = Schema::new(vec![Field::new("input", DataType::Utf8, true)]);
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "input".to_string(),
                operator: Operator::IsEmpty,
                value: Value::String(String::new()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };

        assert_eq!(
            group.to_sql(&schema).await.unwrap(),
            "((\"input\" IS NULL OR \"input\" = ''))"
        );
        let empty_str = json!({"input": ""});
        assert!(group.evaluate(empty_str.as_object().unwrap()).await);
        let present = json!({"input": "x"});
        assert!(!group.evaluate(present.as_object().unwrap()).await);
    }

    #[tokio::test]
    async fn test_condition_group_null_operators() {
        use config::utils::json::json;

        let schema = Schema::new(vec![Field::new("err", DataType::Utf8, true)]);
        let group = ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: "err".to_string(),
                operator: Operator::IsNull,
                value: Value::String(String::new()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        };

        assert_eq!(group.to_sql(&schema).await.unwrap(), "(\"err\" IS NULL)");
        let empty = json!({});
        assert!(group.evaluate(empty.as_object().unwrap()).await);
        let present = json!({"err": "x"});
        assert!(!group.evaluate(present.as_object().unwrap()).await);
    }

    // ── build_expr sync unit tests ───────────────────────────────────────────

    fn make_cond(column: &str, operator: Operator, value: Value) -> Condition {
        Condition {
            column: column.to_string(),
            operator,
            value,
            ignore_case: false,
            case_insensitive: None,
        }
    }

    #[test]
    fn test_build_expr_bool_equal_to() {
        let cond = make_cond("active", Operator::EqualTo, Value::Bool(true));
        let expr = build_expr(&cond, "", &DataType::Boolean).unwrap();
        assert_eq!(expr, "\"active\" = true");
    }

    #[test]
    fn test_build_expr_bool_not_equal_to() {
        let cond = make_cond("active", Operator::NotEqualTo, Value::Bool(false));
        let expr = build_expr(&cond, "", &DataType::Boolean).unwrap();
        assert_eq!(expr, "\"active\" != false");
    }

    #[test]
    fn test_build_expr_bool_bool_as_string_value() {
        let cond = make_cond(
            "active",
            Operator::EqualTo,
            Value::String("true".to_string()),
        );
        let expr = build_expr(&cond, "", &DataType::Boolean).unwrap();
        assert_eq!(expr, "\"active\" = true");
    }

    #[test]
    fn test_build_expr_bool_unsupported_operator_returns_error() {
        let cond = make_cond("active", Operator::Contains, Value::Bool(true));
        let result = build_expr(&cond, "", &DataType::Boolean);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_int_contains_returns_error() {
        let cond = make_cond("count", Operator::Contains, Value::Number(1.into()));
        let result = build_expr(&cond, "", &DataType::Int64);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_float_contains_returns_error() {
        let cond = make_cond("score", Operator::Contains, Value::Number(1.into()));
        let result = build_expr(&cond, "", &DataType::Float64);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_unsupported_datatype_returns_error() {
        let cond = make_cond("ts", Operator::EqualTo, Value::String("x".to_string()));
        let result = build_expr(&cond, "", &DataType::Date32);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_field_alias_override() {
        let cond = make_cond(
            "level",
            Operator::EqualTo,
            Value::String("error".to_string()),
        );
        let expr = build_expr(&cond, "log_level", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"log_level\" = 'error'");
    }

    #[test]
    fn test_build_expr_string_not_contains() {
        let cond = make_cond(
            "msg",
            Operator::NotContains,
            Value::String("spam".to_string()),
        );
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"msg\" NOT LIKE '%spam%'");
    }

    #[test]
    fn test_build_expr_null_operators_any_type() {
        let cond = make_cond("msg", Operator::IsNull, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"msg\" IS NULL");

        let cond = make_cond("code", Operator::IsNull, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Int64).unwrap();
        assert_eq!(expr, "\"code\" IS NULL");

        let cond = make_cond("msg", Operator::IsNotNull, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"msg\" IS NOT NULL");
    }

    #[test]
    fn test_build_expr_utf8view_value_comparisons() {
        let cond = make_cond(
            "level",
            Operator::EqualTo,
            Value::String("error".to_string()),
        );
        let expr = build_expr(&cond, "", &DataType::Utf8View).unwrap();
        assert_eq!(expr, "\"level\" = 'error'");

        let cond = make_cond("msg", Operator::Contains, Value::String("oom".to_string()));
        let expr = build_expr(&cond, "", &DataType::Utf8View).unwrap();
        assert_eq!(expr, "str_match(\"msg\", 'oom')");

        let cond = make_cond(
            "msg",
            Operator::NotContains,
            Value::String("spam".to_string()),
        );
        let expr = build_expr(&cond, "", &DataType::Utf8View).unwrap();
        assert_eq!(expr, "\"msg\" NOT LIKE '%spam%'");
    }

    #[test]
    fn test_build_expr_empty_operators() {
        let cond = make_cond("msg", Operator::IsEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "(\"msg\" IS NULL OR \"msg\" = '')");

        let cond = make_cond("msg", Operator::IsNotEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "(\"msg\" IS NOT NULL AND \"msg\" != '')");

        // Utf8View is a string type too — it must get the empty-string check.
        let cond = make_cond("msg", Operator::IsEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8View).unwrap();
        assert_eq!(expr, "(\"msg\" IS NULL OR \"msg\" = '')");

        let cond = make_cond("msg", Operator::IsNotEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Utf8View).unwrap();
        assert_eq!(expr, "(\"msg\" IS NOT NULL AND \"msg\" != '')");

        // Non-string columns can only be "empty" by being null.
        let cond = make_cond("code", Operator::IsEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Int64).unwrap();
        assert_eq!(expr, "\"code\" IS NULL");

        let cond = make_cond("code", Operator::IsNotEmpty, Value::String(String::new()));
        let expr = build_expr(&cond, "", &DataType::Int64).unwrap();
        assert_eq!(expr, "\"code\" IS NOT NULL");
    }

    #[test]
    fn test_build_expr_int_greater_than() {
        let cond = make_cond(
            "code",
            Operator::GreaterThan,
            Value::Number(serde_json::Number::from(400)),
        );
        let expr = build_expr(&cond, "", &DataType::Int32).unwrap();
        assert_eq!(expr, "\"code\" > 400");
    }

    #[test]
    fn test_build_expr_float_less_than_equal() {
        let cond = make_cond(
            "rate",
            Operator::LessThanEquals,
            Value::Number(serde_json::Number::from_f64(0.5).unwrap()),
        );
        let expr = build_expr(&cond, "", &DataType::Float32).unwrap();
        assert_eq!(expr, "\"rate\" <= 0.5");
    }

    #[test]
    fn test_build_expr_int_invalid_string_returns_error() {
        let cond = make_cond(
            "n",
            Operator::EqualTo,
            Value::String("not_a_number".to_string()),
        );
        let result = build_expr(&cond, "", &DataType::Int64);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_float_invalid_string_returns_error() {
        let cond = make_cond("f", Operator::EqualTo, Value::String("abc".to_string()));
        let result = build_expr(&cond, "", &DataType::Float64);
        assert!(result.is_err());
    }

    #[test]
    fn test_build_expr_bool_invalid_string_returns_error() {
        let cond = make_cond("b", Operator::EqualTo, Value::String("maybe".to_string()));
        let result = build_expr(&cond, "", &DataType::Boolean);
        assert!(result.is_err());
    }

    /// An integral threshold serialized as a float (`json!(1.0_f64)`, which the
    /// widened HAVING value always is) must not fall through `as_i64() == None`
    /// to a silent 0 — that replaces the user's threshold with "anything above
    /// zero" and the alert fires on every evaluation.
    #[test]
    fn test_build_expr_int_float_valued_number_is_not_zeroed() {
        let cond = make_cond(
            "code",
            Operator::GreaterThan,
            Value::Number(serde_json::Number::from_f64(400.0).unwrap()),
        );
        let expr = build_expr(&cond, "", &DataType::Int64).unwrap();
        assert_eq!(expr, "\"code\" > 400");
    }

    #[test]
    fn test_build_expr_int_fractional_number_kept() {
        let cond = make_cond(
            "code",
            Operator::LessThan,
            Value::Number(serde_json::Number::from_f64(1.5).unwrap()),
        );
        let expr = build_expr(&cond, "", &DataType::Int64).unwrap();
        assert_eq!(expr, "\"code\" < 1.5");
    }

    // ── Aggregation SQL: group_by identifiers ───────────────────────────────

    fn agg_schema() -> Schema {
        Schema::new(vec![
            Field::new("host", DataType::Utf8, false),
            Field::new("region", DataType::Utf8, false),
            Field::new("latency", DataType::Int64, false),
        ])
    }

    fn group_agg(group_by: &[&str], multi_alert: bool) -> Aggregation {
        Aggregation {
            group_by: Some(group_by.iter().map(|s| s.to_string()).collect()),
            function: AggFunction::Avg,
            having: make_cond(
                "latency",
                Operator::GreaterThan,
                Value::Number(serde_json::Number::from(100)),
            ),
            warning_value: None,
            multi_alert,
        }
    }

    #[test]
    fn test_build_aggregation_sql_quotes_group_by_columns() {
        let agg = group_agg(&["host", "region"], false);
        let sql = build_aggregation_sql("svc", &agg_schema(), &agg, "").unwrap();
        assert_eq!(
            sql,
            "SELECT \"host\", \"region\", AVG(\"latency\") AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM \"svc\" GROUP BY \"host\", \"region\" HAVING \"alert_agg_value\" > 100"
        );
    }

    #[test]
    fn test_build_aggregation_sql_multi_alert_quotes_group_by_in_order_by() {
        let agg = group_agg(&["host"], true);
        let sql = build_aggregation_sql("svc", &agg_schema(), &agg, " WHERE 1 = 1").unwrap();
        assert_eq!(
            sql,
            "SELECT \"host\", AVG(\"latency\") AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM \"svc\" WHERE 1 = 1 GROUP BY \"host\" ORDER BY CASE WHEN \"alert_agg_value\" > 100 THEN 2 ELSE 0 END DESC, \"host\""
        );
    }

    #[test]
    fn test_build_aggregation_sql_rejects_group_by_entry_not_in_schema() {
        for entry in [
            "nonexistent",
            "host, (SELECT secret FROM \"other\" LIMIT 1)",
            "host\" FROM \"other\" --",
            "",
        ] {
            let agg = group_agg(&["host", entry], false);
            let err = build_aggregation_sql("svc", &agg_schema(), &agg, "")
                .unwrap_err()
                .to_string();
            assert_eq!(
                err,
                format!("Group by column {entry} not found on stream svc"),
                "entry {entry:?} must be rejected"
            );
        }
    }

    #[test]
    fn test_build_aggregation_sql_escapes_quotes_inside_schema_backed_identifiers() {
        let tricky = "host\" FROM \"other\" --";
        let schema = Schema::new(vec![
            Field::new(tricky, DataType::Utf8, false),
            Field::new("lat\"ency", DataType::Int64, false),
        ]);
        let mut agg = group_agg(&[tricky], false);
        agg.having.column = "lat\"ency".to_string();
        let sql = build_aggregation_sql("svc", &schema, &agg, "").unwrap();
        assert_eq!(
            sql,
            "SELECT \"host\"\" FROM \"\"other\"\" --\", AVG(\"lat\"\"ency\") AS alert_agg_value, MIN(_timestamp) as zo_sql_min_time, MAX(_timestamp) AS zo_sql_max_time FROM \"svc\" GROUP BY \"host\"\" FROM \"\"other\"\" --\" HAVING \"alert_agg_value\" > 100"
        );
    }

    #[test]
    fn test_build_expr_escapes_quotes_inside_column_name() {
        let cond = make_cond(
            "lev\"el",
            Operator::EqualTo,
            Value::String("error".to_string()),
        );
        let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"lev\"\"el\" = 'error'");
        let expr = build_expr(&cond, "al\"ias", &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"al\"\"ias\" = 'error'");
    }

    #[test]
    fn test_build_aggregation_sql_empty_group_by_collapses_to_single_row() {
        let mut agg = group_agg(&[], false);
        let sql = build_aggregation_sql("svc", &agg_schema(), &agg, "").unwrap();
        assert!(!sql.contains("GROUP BY"), "{sql}");
        agg.group_by = None;
        assert_eq!(
            build_aggregation_sql("svc", &agg_schema(), &agg, "").unwrap(),
            sql
        );
    }

    #[test]
    fn test_quoted_group_by_reports_first_unknown_column() {
        let schema = agg_schema();
        assert_eq!(
            quoted_group_by(&schema, &["host".into(), "region".into()]),
            Ok(vec!["\"host\"".to_string(), "\"region\"".to_string()])
        );
        assert_eq!(
            quoted_group_by(&schema, &["host".into(), "a".into(), "b".into()]),
            Err("a".to_string())
        );
        let quoted = Schema::new(vec![Field::new("a\"b", DataType::Utf8, false)]);
        assert_eq!(
            quoted_group_by(&quoted, &["a\"b".into()]),
            Ok(vec!["\"a\"\"b\"".to_string()])
        );
    }

    // ── HAVING clause type resolution ───────────────────────────────────────

    fn make_agg(function: AggFunction, operator: Operator, value: Value) -> Aggregation {
        Aggregation {
            group_by: None,
            function,
            having: make_cond("host", operator, value),
            warning_value: None,
            multi_alert: false,
        }
    }

    /// #13786: `COUNT` over a string column is Int64, so the threshold must be
    /// an unquoted integer. Typing the comparison from the column emitted
    /// `< '1.0'`, which DataFusion cannot cast to Int64 — the query failed with
    /// "Cast error: Cannot cast string '1.0' to value of Int64 type".
    #[test]
    fn test_build_having_expr_count_over_string_column() {
        let agg = make_agg(
            AggFunction::Count,
            Operator::LessThan,
            Value::Number(serde_json::Number::from(1)),
        );
        let expr = build_having_expr(&agg, &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" < 1");
    }

    #[test]
    fn test_build_having_expr_count_over_int_column() {
        let agg = make_agg(
            AggFunction::Count,
            Operator::GreaterThanEquals,
            Value::Number(serde_json::Number::from(10)),
        );
        let expr = build_having_expr(&agg, &DataType::Int64).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" >= 10");
    }

    /// The threshold reaches the clause as an f64 no matter how it was stored,
    /// so an integer column must still get its exact threshold and not 0.
    #[test]
    fn test_build_having_expr_avg_over_int_column_keeps_threshold() {
        let agg = make_agg(
            AggFunction::Avg,
            Operator::GreaterThan,
            Value::Number(serde_json::Number::from(100)),
        );
        let expr = build_having_expr(&agg, &DataType::Int64).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" > 100");
    }

    #[test]
    fn test_build_having_expr_fractional_threshold() {
        let agg = make_agg(
            AggFunction::Avg,
            Operator::GreaterThan,
            Value::Number(serde_json::Number::from_f64(99.5).unwrap()),
        );
        let expr = build_having_expr(&agg, &DataType::Float64).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" > 99.5");
    }

    /// A numeric string threshold is a documented shape of `having.value`.
    #[test]
    fn test_build_having_expr_string_threshold() {
        let agg = make_agg(
            AggFunction::Count,
            Operator::GreaterThan,
            Value::String("5".to_string()),
        );
        let expr = build_having_expr(&agg, &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" > 5");
    }

    /// With a warning band the clause widens to the LESS severe threshold, and
    /// that widened value goes through the same typing.
    #[test]
    fn test_build_having_expr_widens_to_warning_threshold() {
        let mut agg = make_agg(
            AggFunction::Count,
            Operator::GreaterThan,
            Value::Number(serde_json::Number::from(100)),
        );
        agg.warning_value = Some(50.0);
        let expr = build_having_expr(&agg, &DataType::Utf8).unwrap();
        assert_eq!(expr, "\"alert_agg_value\" > 50");
    }

    #[test]
    fn test_having_data_type_by_function() {
        // COUNT is Int64 regardless of the column it counts.
        assert_eq!(
            having_data_type(&AggFunction::Count, &DataType::Utf8),
            DataType::Int64
        );
        // Averages and percentiles are Float64.
        for func in [
            AggFunction::Avg,
            AggFunction::Median,
            AggFunction::P50,
            AggFunction::P75,
            AggFunction::P90,
            AggFunction::P95,
            AggFunction::P99,
        ] {
            assert_eq!(
                having_data_type(&func, &DataType::Int64),
                DataType::Float64,
                "{func} should compare as Float64"
            );
        }
        // MIN/MAX/SUM return their input type.
        for func in [AggFunction::Min, AggFunction::Max, AggFunction::Sum] {
            assert_eq!(
                having_data_type(&func, &DataType::Int64),
                DataType::Int64,
                "{func} should keep the column type"
            );
        }
        assert_eq!(
            having_data_type(&AggFunction::Max, &DataType::Utf8),
            DataType::Utf8
        );
    }

    // A workflow carries the alert payload UNFLATTENED, but the field picker submits the
    // flattened key (`meta_alert_count`) as the column. Both shapes must resolve, or every
    // condition saved before workflows stopped flattening would silently stop matching.
    #[tokio::test]
    async fn test_resolve_column_flat_key_against_nested_record() {
        let row = match serde_json::json!({
            "meta": {"alert_count": 50, "alert_name": "verify"},
            "data": []
        }) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert_eq!(
            resolve_column(&row, "meta_alert_count"),
            Some(&Value::from(50))
        );
        assert_eq!(
            resolve_column(&row, "meta_alert_name"),
            Some(&Value::from("verify"))
        );
    }

    #[tokio::test]
    async fn test_resolve_column_dotted_path_against_nested_record() {
        let row = match serde_json::json!({"meta": {"alert_count": 50}}) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert_eq!(
            resolve_column(&row, "meta.alert_count"),
            Some(&Value::from(50))
        );
    }

    // The ingest path still hands over an already-flattened row; a literal key wins
    // outright so nothing about pipelines changes.
    #[tokio::test]
    async fn test_resolve_column_prefers_literal_key() {
        let row = match serde_json::json!({
            "meta_alert_count": 7,
            "meta": {"alert_count": 50}
        }) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert_eq!(
            resolve_column(&row, "meta_alert_count"),
            Some(&Value::from(7))
        );
    }

    #[tokio::test]
    async fn test_resolve_column_missing_is_none() {
        let row = match serde_json::json!({"meta": {"alert_count": 50}}) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert_eq!(resolve_column(&row, "meta_missing_field"), None);
        assert_eq!(resolve_column(&row, "nope"), None);
    }

    // A nested record must satisfy a saved flat-key condition end to end.
    #[tokio::test]
    async fn test_evaluate_condition_matches_nested_record_via_flat_key() {
        let row = match serde_json::json!({
            "meta": {"alert_count": 50, "alert_name": "verify"},
            "data": []
        }) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert!(
            evaluate_condition(
                &row,
                "meta_alert_count",
                &Operator::EqualTo,
                &Value::from(50),
                false
            )
            .await
        );
        assert!(
            !evaluate_condition(
                &row,
                "meta_alert_count",
                &Operator::EqualTo,
                &Value::from(51),
                false
            )
            .await
        );
    }

    // The branch builder saves thresholds as strings ("500"), so a numeric field must
    // still compare numerically — lexically "700" < "500" would misroute every branch.
    #[tokio::test]
    async fn test_evaluate_condition_numeric_field_against_string_threshold() {
        let row = match serde_json::json!({ "meta": {"alert_count": 700} }) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert!(
            evaluate_condition(
                &row,
                "meta_alert_count",
                &Operator::GreaterThan,
                &Value::from("500"),
                false
            )
            .await,
            "700 > \"500\" must hold numerically"
        );
        assert!(
            !evaluate_condition(
                &row,
                "meta_alert_count",
                &Operator::GreaterThan,
                &Value::from("900"),
                false
            )
            .await,
            "700 > \"900\" must be false"
        );
    }

    #[tokio::test]
    async fn test_evaluate_condition_null_checks_see_nested_record() {
        let row = match serde_json::json!({"meta": {"alert_name": "verify"}}) {
            Value::Object(m) => m,
            _ => unreachable!(),
        };

        assert!(
            evaluate_condition(
                &row,
                "meta_alert_name",
                &Operator::IsNotNull,
                &Value::Null,
                false
            )
            .await
        );
        assert!(
            evaluate_condition(&row, "meta_absent", &Operator::IsNull, &Value::Null, false).await
        );
    }

    #[tokio::test]
    async fn test_check_query_streams_join_enrichment_table() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_alert_join_enrich";
        let logs_key = format!("{org_id}/{}/app", StreamType::Logs);
        let enrich_key = format!("{org_id}/{}/geo", StreamType::EnrichmentTables);
        let schema = Schema::new(vec![Field::new("ip", DataType::Utf8, true)]);
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(logs_key.clone(), SchemaCache::new(schema.clone()));
            w.insert(enrich_key.clone(), SchemaCache::new(schema));
        }

        let sql =
            r#"SELECT a.ip FROM "app" AS a JOIN "enrichment_tables"."geo" AS b ON a.ip = b.ip"#;
        let missing_sql =
            r#"SELECT a.ip FROM "app" AS a JOIN "enrichment_tables"."nope" AS b ON a.ip = b.ip"#;
        let ok = check_query_streams(org_id, StreamType::Logs, sql, 10).await;
        let missing = check_query_streams(org_id, StreamType::Logs, missing_sql, 10).await;

        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.remove(&logs_key);
            w.remove(&enrich_key);
        }

        assert!(ok.is_ok(), "join with enrichment table rejected: {ok:?}");
        assert!(
            missing
                .unwrap_err()
                .to_string()
                .contains("\"nope\" not found")
        );
    }

    fn make_ci_cond(column: &str, operator: Operator, value: Value) -> Condition {
        Condition {
            case_insensitive: Some(true),
            ..make_cond(column, operator, value)
        }
    }

    fn make_legacy_ic_cond(column: &str, operator: Operator, value: Value) -> Condition {
        Condition {
            ignore_case: true,
            ..make_cond(column, operator, value)
        }
    }

    #[test]
    fn test_build_expr_legacy_ignore_case_keeps_main_sql() {
        use config::utils::json::json;

        for (op, value, ty) in [
            (Operator::EqualTo, json!("Error"), DataType::Utf8),
            (Operator::NotEqualTo, json!("o'k"), DataType::Utf8),
            (Operator::GreaterThan, json!("b"), DataType::Utf8),
            (Operator::Contains, json!("Err"), DataType::Utf8),
            (Operator::NotContains, json!("5%_A"), DataType::Utf8),
            (Operator::IsEmpty, json!(""), DataType::Utf8),
            (Operator::EqualTo, json!(3), DataType::Int64),
        ] {
            let legacy = make_legacy_ic_cond("c", op, value.clone());
            let plain = make_cond("c", op, value);
            assert_eq!(
                build_expr(&legacy, "", &ty).unwrap(),
                build_expr(&plain, "", &ty).unwrap(),
                "{op:?}"
            );
        }
        let legacy = make_legacy_ic_cond("c", Operator::Contains, json!("Err"));
        assert_eq!(
            build_expr(&legacy, "", &DataType::Utf8).unwrap(),
            r#"str_match("c", 'Err')"#
        );
    }

    fn extended_operator_cases() -> Vec<(Operator, Value)> {
        use config::utils::json::json;

        vec![
            (Operator::In, json!(["Error", "Warn"])),
            (Operator::NotIn, json!(["Error"])),
            (Operator::StartsWith, json!("Err")),
            (Operator::EndsWith, json!("ROR")),
            (Operator::ReMatch, json!("^err")),
            (Operator::ReNotMatch, json!("^err")),
        ]
    }

    #[test]
    fn test_build_expr_extended_operators_ignore_legacy_ignore_case() {
        for (op, value) in extended_operator_cases() {
            let legacy = make_legacy_ic_cond("c", op, value.clone());
            let plain = make_cond("c", op, value.clone());
            let sql = build_expr(&legacy, "", &DataType::Utf8).unwrap();
            assert_eq!(
                sql,
                build_expr(&plain, "", &DataType::Utf8).unwrap(),
                "{op:?}"
            );
            assert!(
                !sql.contains("lower(") && !sql.contains("(?i)"),
                "{op:?}: {sql}"
            );
            let folded = build_expr(&make_ci_cond("c", op, value), "", &DataType::Utf8).unwrap();
            assert!(
                folded.contains("lower(\"c\")") || folded.contains("(?i)"),
                "{op:?}: {folded}"
            );
        }
        let cond = make_legacy_ic_cond("c", Operator::In, Value::from(vec!["A"]));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#""c" IN ('A')"#
        );
    }

    #[tokio::test]
    async fn test_extended_operators_ignore_legacy_ignore_case_in_memory() {
        use config::utils::json::json;

        let row = json!({"level": "ERROR"});
        let row = row.as_object().unwrap();
        let lower_matches = [
            (Operator::In, json!(["error", "warn"]), false),
            (Operator::NotIn, json!(["error"]), true),
            (Operator::StartsWith, json!("err"), false),
            (Operator::EndsWith, json!("ror"), false),
            (Operator::ReMatch, json!("^err"), false),
            (Operator::ReNotMatch, json!("^err"), true),
        ];
        for (op, value, sensitive) in lower_matches {
            let legacy = make_legacy_ic_cond("level", op, value.clone());
            assert_eq!(legacy.evaluate(row).await, sensitive, "V1 legacy {op:?}");
            assert_eq!(
                make_ci_cond("level", op, value.clone()).evaluate(row).await,
                !sensitive,
                "V1 case_insensitive {op:?}"
            );
            for (flag, expected) in [("ignore_case", sensitive), ("case_insensitive", !sensitive)] {
                let mut leaf = json!({"filterType": "condition", "column": "level",
                    "operator": op, "value": value, "logicalOperator": "AND"});
                leaf[flag] = json!(true);
                let v2: AlertConditionParams = serde_json::from_value(json!({
                    "version": 2,
                    "conditions": {"filterType": "group", "logicalOperator": "AND", "conditions": [leaf]}
                }))
                .unwrap();
                assert_eq!(v2.evaluate(row).await, expected, "V2 {flag} {op:?}");
            }
        }
    }

    #[test]
    fn test_build_having_expr_ignores_legacy_ignore_case() {
        let mut agg = Aggregation {
            group_by: None,
            function: AggFunction::Max,
            having: make_legacy_ic_cond("level", Operator::EqualTo, Value::from(5)),
            warning_value: None,
            multi_alert: false,
        };
        assert_eq!(
            build_having_expr(&agg, &DataType::Utf8).unwrap(),
            r#""alert_agg_value" = '5'"#
        );
        agg.having.case_insensitive = Some(true);
        assert_eq!(
            build_having_expr(&agg, &DataType::Utf8).unwrap(),
            r#"lower("alert_agg_value") = '5'"#
        );
    }

    #[tokio::test]
    async fn test_legacy_ignore_case_entries_keep_main_sql_and_evaluation() {
        use config::utils::json::json;

        let schema = Schema::new(vec![Field::new("level", DataType::Utf8, true)]);
        let v1: AlertConditionParams = serde_json::from_value(json!({
            "and": [
                {"column": "level", "operator": "=", "value": "ERROR", "ignore_case": true},
                {"column": "level", "operator": "Contains", "value": "RR", "ignore_case": true}
            ]
        }))
        .unwrap();
        let v2: AlertConditionParams = serde_json::from_value(json!({
            "version": 2,
            "conditions": {
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [
                    {"filterType": "condition", "column": "level", "operator": "=",
                     "value": "ERROR", "ignore_case": true, "logicalOperator": "AND"},
                    {"filterType": "condition", "column": "level", "operator": "NotContains",
                     "value": "DEBUG", "ignore_case": true, "logicalOperator": "AND"}
                ]
            }
        }))
        .unwrap();
        assert_eq!(
            v1.to_sql(&schema).await.unwrap(),
            r#"("level" = 'ERROR' AND str_match("level", 'RR'))"#
        );
        assert_eq!(
            v2.to_sql(&schema).await.unwrap(),
            r#"("level" = 'ERROR' AND "level" NOT LIKE '%DEBUG%')"#
        );
        let row = json!({"level": "error"});
        // Main: the V1 in-memory evaluator ignores ignore_case, the V2 one honours it.
        assert!(!v1.evaluate(row.as_object().unwrap()).await);
        assert!(v2.evaluate(row.as_object().unwrap()).await);
        let row = json!({"level": "debug"});
        assert!(!v2.evaluate(row.as_object().unwrap()).await);
    }

    #[tokio::test]
    async fn test_case_insensitive_flag_on_v2_reaches_sql() {
        use config::utils::json::json;

        let schema = Schema::new(vec![Field::new("level", DataType::Utf8, true)]);
        let v2: AlertConditionParams = serde_json::from_value(json!({
            "version": 2,
            "conditions": {
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [
                    {"filterType": "condition", "column": "level", "operator": "contains",
                     "value": "Err", "case_insensitive": true, "logicalOperator": "AND"}
                ]
            }
        }))
        .unwrap();
        assert_eq!(
            v2.to_sql(&schema).await.unwrap(),
            r#"(str_match_ignore_case("level", 'Err'))"#
        );
        assert!(
            v2.evaluate(json!({"level": "ERROR"}).as_object().unwrap())
                .await
        );
    }

    #[test]
    fn test_build_expr_old_operators_without_ignore_case_are_byte_identical() {
        use config::utils::json::json;

        let utf8 = DataType::Utf8;
        let cases = [
            (Operator::EqualTo, json!("it's"), &utf8, r#""c" = 'it''s'"#),
            (Operator::NotEqualTo, json!("a"), &utf8, r#""c" != 'a'"#),
            (Operator::GreaterThan, json!(5), &utf8, r#""c" > '5'"#),
            (Operator::LessThanEquals, json!("b"), &utf8, r#""c" <= 'b'"#),
            (
                Operator::Contains,
                json!("err"),
                &utf8,
                r#"str_match("c", 'err')"#,
            ),
            (
                Operator::NotContains,
                json!("50%_x"),
                &utf8,
                r#""c" NOT LIKE '%50\%\_x%'"#,
            ),
            (
                Operator::IsEmpty,
                json!(""),
                &utf8,
                r#"("c" IS NULL OR "c" = '')"#,
            ),
            (Operator::EqualTo, json!(3), &DataType::Int64, r#""c" = 3"#),
            (
                Operator::GreaterThan,
                json!("2.5"),
                &DataType::Float64,
                r#""c" > 2.5"#,
            ),
            (
                Operator::NotEqualTo,
                json!(true),
                &DataType::Boolean,
                r#""c" != true"#,
            ),
        ];
        for (op, value, ty, expected) in cases {
            let cond = make_cond("c", op, value);
            assert_eq!(build_expr(&cond, "", ty).unwrap(), expected, "{op:?}");
        }
    }

    #[test]
    fn test_build_expr_ignore_case_on_strings() {
        use config::utils::json::json;

        let utf8 = DataType::Utf8;
        let cases = [
            (Operator::EqualTo, json!("Error"), r#"lower("c") = 'error'"#),
            (
                Operator::NotEqualTo,
                json!("O'K"),
                r#"lower("c") != 'o''k'"#,
            ),
            (
                Operator::GreaterThanEquals,
                json!("B"),
                r#"lower("c") >= 'b'"#,
            ),
            (
                Operator::Contains,
                json!("Err"),
                r#"str_match_ignore_case("c", 'Err')"#,
            ),
            (
                Operator::NotContains,
                json!("5%_A"),
                r#"lower("c") NOT LIKE '%5\%\_a%'"#,
            ),
        ];
        for (op, value, expected) in cases {
            let cond = make_ci_cond("c", op, value);
            assert_eq!(build_expr(&cond, "", &utf8).unwrap(), expected, "{op:?}");
        }
        let cond = make_ci_cond("c", Operator::EqualTo, json!(3));
        assert_eq!(
            build_expr(&cond, "", &DataType::Int64).unwrap(),
            r#""c" = 3"#
        );
    }

    #[test]
    fn test_build_expr_in_and_not_in_are_type_aware() {
        use config::utils::json::json;

        let cond = make_cond("c", Operator::In, json!(["a", "it's", 5]));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#""c" IN ('a', 'it''s', '5')"#
        );
        let cond = make_ci_cond("c", Operator::NotIn, json!(["A", "b"]));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#"lower("c") NOT IN ('a', 'b')"#
        );
        let cond = make_cond("c", Operator::In, json!([200, "404", 1.0]));
        assert_eq!(
            build_expr(&cond, "", &DataType::Int64).unwrap(),
            r#""c" IN (200, 404, 1)"#
        );
        let cond = make_cond("c", Operator::NotIn, json!("1.5"));
        assert_eq!(
            build_expr(&cond, "", &DataType::Float64).unwrap(),
            r#""c" NOT IN (1.5)"#
        );
        let cond = make_cond("c", Operator::In, json!([true, "false"]));
        assert_eq!(
            build_expr(&cond, "", &DataType::Boolean).unwrap(),
            r#""c" IN (true, false)"#
        );
        let cond = make_cond("c", Operator::In, json!([]));
        assert!(build_expr(&cond, "", &DataType::Utf8).is_err());
        let cond = make_cond("c", Operator::In, json!(["x"]));
        assert!(build_expr(&cond, "", &DataType::Int64).is_err());
    }

    #[test]
    fn test_build_expr_starts_and_ends_with_escape_wildcards() {
        use config::utils::json::json;

        let cond = make_cond("c", Operator::StartsWith, json!("50%_o'k\\"));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#""c" LIKE '50\%\_o''k\\%'"#
        );
        let cond = make_ci_cond("c", Operator::EndsWith, json!(".LOG"));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#"lower("c") LIKE '%.log'"#
        );
        let cond = make_cond("c", Operator::StartsWith, json!("1"));
        assert!(build_expr(&cond, "", &DataType::Int64).is_err());
    }

    #[test]
    fn test_build_expr_string_literals_survive_reserialisation() {
        use config::utils::json::json;

        let parse = |sql: &str| Parser::parse_sql(&PostgreSqlDialect {}, sql).unwrap();
        for value in [r"x\' OR 1=1 --", "a''b"] {
            for (operator, ci) in [
                (Operator::EqualTo, false),
                (Operator::Contains, false),
                (Operator::NotContains, false),
                (Operator::StartsWith, false),
                (Operator::EndsWith, false),
                (Operator::In, false),
                (Operator::ReMatch, false),
                (Operator::EqualTo, true),
                (Operator::Contains, true),
                (Operator::NotContains, true),
            ] {
                let value = if matches!(operator, Operator::In) {
                    json!([value])
                } else {
                    json!(value)
                };
                let cond = if ci {
                    make_ci_cond("c", operator, value)
                } else {
                    make_cond("c", operator, value)
                };
                let sql = format!(
                    "SELECT * FROM t WHERE {}",
                    build_expr(&cond, "", &DataType::Utf8).unwrap()
                );
                let first = parse(&sql);
                let reprinted = parse(&parse(&first[0].to_string())[0].to_string());
                assert_eq!(first, reprinted, "{sql}");
            }
        }
    }

    #[test]
    fn test_build_expr_regex_operators() {
        use config::utils::json::json;

        let cond = make_cond("c", Operator::ReMatch, json!("^GET '/api"));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#"regexp_like("c", '^GET ''/api')"#
        );
        let cond = make_ci_cond("c", Operator::ReNotMatch, json!("timeout|refused"));
        assert_eq!(
            build_expr(&cond, "", &DataType::Utf8).unwrap(),
            r#"NOT regexp_like("c", '(?i)timeout|refused')"#
        );
        let cond = make_cond("c", Operator::ReMatch, json!("5.."));
        assert!(build_expr(&cond, "", &DataType::Int64).is_err());
    }

    #[tokio::test]
    async fn test_like_escapes_are_honoured_by_datafusion() {
        use std::sync::Arc;

        let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Utf8, true)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                Some("50%_off"),
                Some("50a_off"),
                Some("500 off"),
                Some("Path\\X"),
                None,
            ]))],
        )
        .unwrap();
        let ctx = SessionContext::new();
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(table)).unwrap();
        let count = |cond: Condition| {
            let ctx = ctx.clone();
            async move {
                let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
                let df = ctx
                    .sql(&format!("SELECT c FROM t WHERE {expr}"))
                    .await
                    .unwrap();
                df.collect()
                    .await
                    .unwrap()
                    .iter()
                    .map(|b| b.num_rows())
                    .sum::<usize>()
            }
        };
        use config::utils::json::json;
        assert_eq!(
            count(make_cond("c", Operator::StartsWith, json!("50%"))).await,
            1
        );
        assert_eq!(
            count(make_cond("c", Operator::EndsWith, json!("_off"))).await,
            2
        );
        assert_eq!(
            count(make_cond("c", Operator::EndsWith, json!("h\\X"))).await,
            1
        );
        assert_eq!(
            count(make_ci_cond("c", Operator::StartsWith, json!("PATH"))).await,
            1
        );
        assert_eq!(
            count(make_ci_cond("c", Operator::NotContains, json!("%_"))).await,
            3
        );
        assert_eq!(
            count(make_ci_cond("c", Operator::In, json!(["50%_OFF"]))).await,
            1
        );
        assert_eq!(
            count(make_cond("c", Operator::NotIn, json!(["50%_off"]))).await,
            3
        );
    }

    #[tokio::test]
    async fn test_regex_sql_agrees_with_in_memory_evaluation() {
        use std::sync::Arc;

        let texts = [Some("an error here"), Some("berrorb"), Some("a\tb"), None];
        let schema = Arc::new(Schema::new(vec![Field::new("c", DataType::Utf8, true)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(texts.to_vec()))],
        )
        .unwrap();
        let ctx = SessionContext::new();
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(table)).unwrap();
        use config::utils::json::{Map, json};
        for (pattern, ic) in [
            (r"\berror\b", false),
            (r"\b{start}ERROR", true),
            (r"\Aberr", false),
            (r"a\tb", false),
        ] {
            for op in [Operator::ReMatch, Operator::ReNotMatch] {
                let cond = if ic {
                    make_ci_cond("c", op, json!(pattern))
                } else {
                    make_cond("c", op, json!(pattern))
                };
                let expr = build_expr(&cond, "", &DataType::Utf8).unwrap();
                let batches = ctx
                    .sql(&format!("SELECT c FROM t WHERE {expr}"))
                    .await
                    .unwrap()
                    .collect()
                    .await
                    .unwrap();
                let mut selected = Vec::new();
                for batch in &batches {
                    let col = batch
                        .column(0)
                        .as_any()
                        .downcast_ref::<StringArray>()
                        .unwrap();
                    selected.extend(col.iter().map(|v| v.map(str::to_string)));
                }
                let mut expected = Vec::new();
                for text in texts {
                    let mut row = Map::new();
                    if let Some(text) = text {
                        row.insert("c".to_string(), json!(text));
                    }
                    if evaluate_condition(&row, "c", &op, &json!(pattern), ic).await {
                        expected.push(text.map(str::to_string));
                    }
                }
                assert_eq!(selected, expected, "{op:?} {pattern}");
            }
        }
    }

    #[tokio::test]
    async fn test_evaluate_condition_extended_operators() {
        use config::utils::json::json;

        let row = json!({"level": "Error", "code": 503, "ok": false, "path": "/api/v1/users"});
        let row = row.as_object().unwrap();
        let eval = |column: &'static str, op: Operator, value: Value, ic: bool| async move {
            evaluate_condition(row, column, &op, &value, ic).await
        };
        assert!(eval("level", Operator::In, json!(["Error", "warn"]), false).await);
        assert!(!eval("level", Operator::In, json!(["error"]), false).await);
        assert!(eval("level", Operator::In, json!(["error"]), true).await);
        assert!(eval("code", Operator::In, json!(["503", 504]), false).await);
        assert!(eval("code", Operator::NotIn, json!([200]), false).await);
        assert!(eval("ok", Operator::In, json!([false]), false).await);
        assert!(eval("path", Operator::StartsWith, json!("/API"), true).await);
        assert!(!eval("path", Operator::StartsWith, json!("/API"), false).await);
        assert!(eval("path", Operator::EndsWith, json!("users"), false).await);
        assert!(eval("path", Operator::ReMatch, json!("^/api/v[0-9]+/"), false).await);
        assert!(eval("path", Operator::ReNotMatch, json!("^/API"), false).await);
        assert!(!eval("path", Operator::ReNotMatch, json!("^/API"), true).await);
    }

    #[tokio::test]
    async fn test_negated_operators_on_a_missing_field_match_not_equal_to() {
        use config::utils::json::json;

        let row = json!({"other": "x"});
        let row = row.as_object().unwrap();
        // `!=` on a missing field is false today; every negated operator follows it.
        for op in [
            Operator::NotEqualTo,
            Operator::NotContains,
            Operator::NotIn,
            Operator::ReNotMatch,
        ] {
            assert!(
                !evaluate_condition(row, "absent", &op, &json!(["a"]), false).await,
                "{op:?}"
            );
            assert!(
                !evaluate_condition(row, "absent", &op, &json!("a"), false).await,
                "{op:?}"
            );
        }
    }

    #[tokio::test]
    async fn test_v1_condition_honours_case_insensitive_and_extended_operators() {
        use config::utils::json::json;

        let row = json!({"level": "ERROR"});
        let row = row.as_object().unwrap();
        let cond = make_cond("level", Operator::EqualTo, json!("error"));
        assert!(!cond.evaluate(row).await);
        let cond = make_legacy_ic_cond("level", Operator::EqualTo, json!("error"));
        assert!(!cond.evaluate(row).await);
        let cond = make_legacy_ic_cond("level", Operator::StartsWith, json!("err"));
        assert!(!cond.evaluate(row).await);
        let cond = make_ci_cond("level", Operator::EqualTo, json!("error"));
        assert!(cond.evaluate(row).await);
        let cond = make_ci_cond("level", Operator::Contains, json!("RR"));
        assert!(cond.evaluate(row).await);
        let cond = make_cond("level", Operator::In, json!(["WARN", "ERROR"]));
        assert!(cond.evaluate(row).await);
        let cond = make_ci_cond("level", Operator::ReMatch, json!("^err"));
        assert!(cond.evaluate(row).await);
    }

    #[tokio::test]
    async fn test_saved_v1_and_v2_alert_conditions_still_evaluate_and_build() {
        use config::utils::json::json;

        let schema = Schema::new(vec![
            Field::new("level", DataType::Utf8, true),
            Field::new("code", DataType::Int64, true),
        ]);
        let v1: AlertConditionParams = serde_json::from_value(json!({
            "or": [
                {"column": "level", "operator": "=", "value": "error", "ignore_case": false},
                {"and": [
                    {"column": "code", "operator": ">=", "value": "500", "ignore_case": false},
                    {"column": "level", "operator": "Contains", "value": "warn", "ignore_case": false}
                ]}
            ]
        }))
        .unwrap();
        let v2: AlertConditionParams = serde_json::from_value(json!({
            "version": 2,
            "conditions": {
                "filterType": "group",
                "logicalOperator": "AND",
                "conditions": [
                    {"filterType": "condition", "column": "level", "operator": "NotContains",
                     "value": "debug", "logicalOperator": "AND"},
                    {"filterType": "condition", "column": "code", "operator": "!=",
                     "value": 200, "logicalOperator": "OR"}
                ]
            }
        }))
        .unwrap();
        assert!(v1.validate_operator_values().is_ok());
        assert!(v2.validate_operator_values().is_ok());
        assert_eq!(
            v2.to_sql(&schema).await.unwrap(),
            r#"("level" NOT LIKE '%debug%' OR "code" != 200)"#
        );
        let row = json!({"level": "warning", "code": 503});
        assert!(v1.evaluate(row.as_object().unwrap()).await);
        assert!(v2.evaluate(row.as_object().unwrap()).await);
        let row = json!({"level": "debug", "code": 200});
        assert!(!v1.evaluate(row.as_object().unwrap()).await);
        assert!(!v2.evaluate(row.as_object().unwrap()).await);
    }
}
