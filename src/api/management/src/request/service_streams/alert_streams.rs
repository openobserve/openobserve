// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! The streams an incident's alerts watch, which its correlate answer lists first.

use std::collections::{BTreeMap, HashMap};

use config::meta::{
    correlation::FieldAlias,
    service_streams::{AlertRef, CorrelationResponse, RelatedStreams, StreamInfo},
    stream::StreamType,
};
use promql_parser::{label::MatchOp, parser::Expr, util::ExprVisitor};

use super::has_data::PlaceStreams;

/// The PromQL label that names a series' metric, which is its stream and never a filter.
const METRIC_NAME_LABEL: &str = "__name__";

/// One alert of the incident and the labels of each of its firings there.
pub(crate) struct Watched {
    pub(crate) stream_type: StreamType,
    pub(crate) stream_name: String,
    pub(crate) alert: AlertRef,
    pub(crate) firings: Vec<HashMap<String, String>>,
}

/// One stream and every incident alert that watches it.
pub(crate) struct Watch {
    pub(crate) stream_type: StreamType,
    pub(crate) stream_name: String,
    pub(crate) alerts: Vec<AlertRef>,
    /// The equality matchers every one of the alerts' queries holds on this stream.
    pub(crate) matchers: BTreeMap<String, String>,
    pub(crate) firings: Vec<HashMap<String, String>>,
}

impl Watch {
    /// The semantic dims every firing carries with one value; one the firings disagree on is
    /// left out, so it never hides a firing.
    pub(crate) fn firing_dims(&self, groups: &[FieldAlias]) -> HashMap<String, String> {
        let mut firings = self
            .firings
            .iter()
            .map(|labels| semantic_dims(labels, groups));
        let Some(mut agreed) = firings.next() else {
            return HashMap::new();
        };
        for dims in firings {
            agreed.retain(|id, value| dims.get(id) == Some(value));
        }
        agreed
    }

    /// The entry for `scoped`, the stream's filters for the firing dims; a matcher of the alert
    /// replaces a dim's filter on the same field.
    pub(crate) fn into_stream_info(self, mut scoped: StreamInfo) -> StreamInfo {
        for field in self.matchers.keys() {
            scoped.filter_spellings.remove(field);
            scoped.filter_aliases.remove(field);
        }
        scoped.filters.extend(self.matchers);
        scoped.alerts = self.alerts;
        scoped
    }
}

/// Matchers a query of one selector type collects per selector of the stream.
struct Selectors<'a> {
    stream_name: &'a str,
    found: Vec<BTreeMap<String, String>>,
}

impl ExprVisitor for Selectors<'_> {
    type Error = ();

    fn pre_visit(&mut self, expr: &Expr) -> Result<bool, Self::Error> {
        let selector = match expr {
            Expr::VectorSelector(vs) => vs,
            Expr::MatrixSelector(ms) => &ms.vs,
            _ => return Ok(true),
        };
        let named = |m: &promql_parser::label::Matcher| {
            m.name == METRIC_NAME_LABEL && matches!(m.op, MatchOp::Equal)
        };
        let name = selector.name.as_deref().or_else(|| {
            let mut names = selector.matchers.matchers.iter().filter(|m| named(m));
            names.next().map(|m| m.value.as_str())
        });
        if name != Some(self.stream_name) {
            return Ok(true);
        }
        // An `or` of matcher sets holds none of them on every series.
        let equal = (selector.matchers.or_matchers.is_empty())
            .then(|| selector.matchers.matchers.iter())
            .into_iter()
            .flatten()
            .filter(|m| matches!(m.op, MatchOp::Equal) && m.name != METRIC_NAME_LABEL)
            .map(|m| (m.name.clone(), m.value.clone()))
            .collect();
        self.found.push(equal);
        Ok(true)
    }
}

/// The alerts grouped by stream, in the order given; an alert listed twice counts once.
pub(crate) fn by_stream(watched: Vec<Watched>) -> Vec<Watch> {
    let mut streams: Vec<Watch> = Vec::new();
    for one in watched {
        let matchers = one
            .alert
            .query
            .as_deref()
            .map(|query| query_matchers(&one.alert.query_type, query, &one.stream_name))
            .unwrap_or_default();
        let same =
            |w: &&mut Watch| w.stream_type == one.stream_type && w.stream_name == one.stream_name;
        match streams.iter_mut().find(same) {
            Some(watch) if watch.alerts.iter().any(|a| a.id == one.alert.id) => {}
            Some(watch) => {
                watch.matchers.retain(|k, v| matchers.get(k) == Some(v));
                watch.alerts.push(one.alert);
                watch.firings.extend(one.firings);
            }
            None => streams.push(Watch {
                stream_type: one.stream_type,
                stream_name: one.stream_name,
                alerts: vec![one.alert],
                matchers,
                firings: one.firings,
            }),
        }
    }
    streams
}

/// The equality matchers on `stream_name` that every row the query reads holds; the rest of
/// the condition stays in the query.
pub(crate) fn query_matchers(
    query_type: &str,
    query: &str,
    stream_name: &str,
) -> BTreeMap<String, String> {
    if query_type != "promql" {
        return config::meta::sql::guaranteed_equalities(query)
            .into_iter()
            .filter(|(field, _)| field != METRIC_NAME_LABEL)
            .collect();
    }
    let Ok(expr) = promql_parser::parser::parse(query) else {
        return BTreeMap::new();
    };
    let mut selectors = Selectors {
        stream_name,
        found: Vec::new(),
    };
    if promql_parser::util::walk_expr(&mut selectors, &expr).is_err() {
        return BTreeMap::new();
    }
    let mut found = selectors.found.into_iter();
    let mut agreed = found.next().unwrap_or_default();
    for matchers in found {
        agreed.retain(|k, v| matchers.get(k) == Some(v));
    }
    agreed
}

/// The metric stream every firing's series names, for an alert whose definition is gone.
pub(crate) fn metric_named_by(firings: &[HashMap<String, String>]) -> Option<String> {
    let mut names = firings.iter().map(|labels| labels.get(METRIC_NAME_LABEL));
    let first = names.next()??;
    names.all(|name| name == Some(first)).then(|| first.clone())
}

/// The correlate answer with the alert streams first in their type's list, a correlated copy of
/// one dropped; with no correlated answer, the alert streams alone.
pub(crate) fn with_alert_streams(
    found: Option<(CorrelationResponse, Vec<PlaceStreams>)>,
    entries: Vec<StreamInfo>,
) -> Option<(CorrelationResponse, Vec<PlaceStreams>)> {
    if entries.is_empty() {
        return found;
    }
    let (mut response, places) = found.unwrap_or_else(|| {
        let empty = RelatedStreams {
            logs: vec![],
            traces: vec![],
            metrics: vec![],
            profiles: vec![],
        };
        let response =
            CorrelationResponse::new(String::new(), HashMap::new(), HashMap::new(), empty);
        (response, Vec::new())
    });
    let related = &mut response.related_streams;
    for kind in [StreamType::Logs, StreamType::Traces, StreamType::Metrics] {
        let list = match kind {
            StreamType::Logs => &mut related.logs,
            StreamType::Traces => &mut related.traces,
            _ => &mut related.metrics,
        };
        let first: Vec<StreamInfo> = entries
            .iter()
            .filter(|entry| entry.stream_type == kind)
            .cloned()
            .collect();
        list.retain(|s| !first.iter().any(|e| e.stream_name == s.stream_name));
        list.splice(0..0, first);
    }
    response.build_all_streams();
    Some((response, places))
}

/// The incident's alert streams for `user_id`, refused as the incident GET refuses it; an alert
/// the user cannot read is left out, a deleted one kept when a firing names its stream.
#[cfg(feature = "enterprise")]
pub(crate) async fn incident_entries(
    org_id: &str,
    user_id: &str,
    incident_id: &str,
    groups: &[FieldAlias],
) -> Result<Vec<StreamInfo>, axum::response::Response> {
    use openobserve_core::authz::unavailable::require_permission;

    use crate::{common::meta::http::HttpResponse as MetaHttpResponse, request::security};
    require_permission(
        security::try_incidents_allowed(org_id, user_id, "GET").await,
        "Unauthorized Access",
    )?;
    let incident = match openobserve_core::alerts::incidents::get_incident_for_reader(
        org_id,
        incident_id,
        user_id,
    )
    .await
    {
        Ok(Some(incident)) => incident,
        Ok(None) => return Err(MetaHttpResponse::not_found("Incident not found")),
        Err(e) => {
            use openobserve_core::authz::unavailable::{
                SITE_PERMISSION_CHECK, list_unavailable, unavailable_response,
            };
            return Err(match list_unavailable(&e) {
                Some(outage) => unavailable_response(SITE_PERMISSION_CHECK, outage),
                None => MetaHttpResponse::internal_error(e),
            });
        }
    };
    let touches_siem = (incident.alerts.iter())
        .any(|alert| security::marks_siem(alert.context_attributes.as_ref()))
        || security::incident_touches_siem(org_id, incident_id).await;
    security::guard_siem_case(org_id, user_id, "GET", touches_siem).await?;
    let mut watched = Vec::new();
    for alert in &incident.alerts {
        let Some(id) = alert.id.map(|id| id.to_string()) else {
            continue;
        };
        if alert.query_condition.query_type == config::meta::alerts::QueryType::Slo {
            continue;
        }
        watched.push(Watched {
            stream_type: alert.stream_type,
            stream_name: alert.stream_name.clone(),
            alert: alert_ref(org_id, &id, alert).await,
            firings: firings_of(&incident.triggers, &id),
        });
    }
    watched.extend(deleted_alerts(org_id, &incident).await);
    // The alert that fired first leads, as the incident's own story does.
    let first_fired = |w: &Watched| {
        (incident.triggers.iter())
            .filter(|t| t.alert_id == w.alert.id)
            .map(|t| t.alert_fired_at)
            .min()
    };
    watched.sort_by_cached_key(|w| (first_fired(w), w.alert.name.clone()));
    let mut entries = Vec::new();
    for watch in by_stream(watched) {
        use o2_enterprise::enterprise::service_streams::storage::stream_filters_for_dims;
        let dims = watch.firing_dims(groups);
        let (name, kind) = (watch.stream_name.clone(), watch.stream_type);
        let scoped = stream_filters_for_dims(org_id, kind, &name, &dims, groups).await;
        entries.push(watch.into_stream_info(scoped.into_stream_info(name, kind)));
    }
    Ok(entries)
}

/// The semantic dims `labels` carry: each group's id, or its first field the labels hold.
fn semantic_dims(
    labels: &HashMap<String, String>,
    groups: &[FieldAlias],
) -> HashMap<String, String> {
    groups
        .iter()
        .filter_map(|group| {
            // An empty alias says nothing, so a later alias of the same group still counts.
            let held = |key: &String| labels.get(key).map(|v| v.trim()).filter(|v| !v.is_empty());
            let value = held(&group.id).or_else(|| {
                let mut fields = group.fields.iter().filter(|f| *f != METRIC_NAME_LABEL);
                fields.find_map(held)
            })?;
            Some((group.id.clone(), value.to_string()))
        })
        .collect()
}

/// What the page charts of an alert: the query it runs, its threshold and when it last changed.
#[cfg(feature = "enterprise")]
async fn alert_ref(org_id: &str, id: &str, alert: &config::meta::alerts::alert::Alert) -> AlertRef {
    use config::meta::alerts::QueryType;
    let condition = &alert.query_condition;
    let query = match condition.query_type {
        QueryType::PromQL => condition.promql.clone(),
        QueryType::SQL => condition.sql.clone(),
        QueryType::Custom => match condition.conditions.as_ref() {
            Some(conditions) => openobserve_core::alerts::build_sql(
                org_id,
                &alert.stream_name,
                alert.stream_type,
                condition,
                conditions,
            )
            .await
            .ok(),
            None => None,
        },
        QueryType::Slo => None,
    };
    // A row-count trigger is not on the chart's scale, so only a value condition is a threshold.
    let threshold = match condition.query_type {
        QueryType::PromQL => condition.promql_condition.as_ref(),
        _ => condition.aggregation.as_ref().map(|agg| &agg.having),
    };
    let value = threshold.and_then(|c| {
        (c.value.as_f64()).or_else(|| c.value.as_str().and_then(|v| v.trim().parse().ok()))
    });
    let operator = threshold
        .and_then(|c| serde_json::to_value(c.operator).ok())
        .and_then(|v| v.as_str().map(String::from));
    AlertRef {
        id: id.to_string(),
        name: alert.name.clone(),
        query_type: condition.query_type.to_string(),
        query: query.filter(|q| !q.trim().is_empty()),
        threshold: value,
        operator: value.and(operator),
        period_secs: Some(alert.trigger_condition.period * 60),
        updated_at: match alert.updated_at {
            Some(at) => Some(at.timestamp_micros()),
            None => written_us(org_id, id).await,
        },
    }
}

// `Alert::updated_at` reads the column as seconds while saves write microseconds, so read it raw.
#[cfg(feature = "enterprise")]
async fn written_us(org_id: &str, id: &str) -> Option<i64> {
    let conn = infra::db::get_orm_client_ro().await;
    let raw = infra::table::alerts::last_written_us(conn, org_id, id)
        .await
        .ok()
        .flatten()?;
    (raw > 0)
        .then(|| config::utils::time::try_parse_i64_to_timestamp_micros(raw))
        .flatten()
}

/// The labels of each firing of alert `id` in the incident.
#[cfg(feature = "enterprise")]
fn firings_of(
    triggers: &[config::meta::alerts::incidents::IncidentAlert],
    id: &str,
) -> Vec<HashMap<String, String>> {
    (triggers.iter())
        .filter(|t| t.alert_id == id)
        .map(|t| t.labels.clone().unwrap_or_default())
        .collect()
}

/// The incident's alerts whose definition is gone and whose firings name their metric stream.
#[cfg(feature = "enterprise")]
async fn deleted_alerts(
    org_id: &str,
    incident: &config::meta::alerts::incidents::IncidentWithAlerts,
) -> Vec<Watched> {
    use config::meta::alerts::incidents::AlertKind;
    let mut ids: Vec<(&str, &str)> = (incident.triggers.iter())
        .filter(|t| t.alert_kind == AlertKind::Internal)
        .map(|t| (t.alert_id.as_str(), t.alert_name.as_str()))
        .collect();
    ids.sort_unstable();
    ids.dedup_by_key(|(id, _)| *id);
    let listed = |id: &str| {
        let alert =
            |a: &config::meta::alerts::alert::Alert| a.id.is_some_and(|k| k.to_string() == id);
        incident.alerts.iter().any(alert) || incident.composite_alerts.iter().any(|c| c.id == id)
    };
    let mut deleted = Vec::new();
    for (id, name) in ids.into_iter().filter(|(id, _)| !listed(id)) {
        let firings = firings_of(&incident.triggers, id);
        let Some(stream_name) = metric_named_by(&firings) else {
            continue;
        };
        let Ok(ksuid) = id.parse() else {
            continue;
        };
        let conn = infra::db::get_orm_client_ro().await;
        // An alert that exists but was not listed is one the user may not read.
        if !matches!(
            db::alerts::alert::get_by_id(conn, org_id, ksuid).await,
            Ok(None)
        ) {
            continue;
        }
        deleted.push(Watched {
            stream_type: StreamType::Metrics,
            stream_name,
            alert: AlertRef {
                id: id.to_string(),
                name: name.to_string(),
                query_type: config::meta::alerts::QueryType::PromQL.to_string(),
                query: None,
                threshold: None,
                operator: None,
                period_secs: None,
                updated_at: None,
            },
            firings,
        });
    }
    deleted
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};

    use config::meta::{
        correlation::FieldAlias,
        service_streams::{AlertRef, CorrelationResponse, RelatedStreams, StreamInfo},
        stream::StreamType,
    };

    use super::{Watched, by_stream, metric_named_by, query_matchers, with_alert_streams};

    const CPU: &str = "floor((1 - avg by(k8s_node_name, k8s_cluster)(system_cpu_utilization{state='idle'})) * 10000) / 100";

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        (pairs.iter())
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn alert(id: &str, query: &str) -> AlertRef {
        AlertRef {
            id: id.to_string(),
            name: format!("alert {id}"),
            query_type: "promql".to_string(),
            query: Some(query.to_string()),
            threshold: Some(80.0),
            operator: Some(">=".to_string()),
            period_secs: Some(600),
            updated_at: None,
        }
    }

    fn watched(id: &str, query: &str, node: &str) -> Watched {
        Watched {
            stream_type: StreamType::Metrics,
            stream_name: "system_cpu_utilization".to_string(),
            alert: alert(id, query),
            firings: vec![map(&[("k8s_cluster", "dev"), ("k8s_node_name", node)])],
        }
    }

    fn correlated(metrics: &[&str]) -> CorrelationResponse {
        let metrics = (metrics.iter())
            .map(|name| {
                let filters = map(&[("k8s_namespace_name", "pentest")]);
                StreamInfo::with_type_and_filters(name.to_string(), StreamType::Metrics, filters)
            })
            .collect();
        let related = RelatedStreams {
            logs: vec![],
            traces: vec![],
            metrics,
            profiles: vec![],
        };
        CorrelationResponse::new("svc".to_string(), map(&[]), map(&[]), related)
    }

    /// The entries as the handler builds them, with the firing dims standing in for ENT's filters.
    fn entries(watched: Vec<Watched>) -> Vec<StreamInfo> {
        let groups = vec![FieldAlias::new(
            "k8s-cluster",
            "K8s Cluster",
            &["k8s_cluster"],
        )];
        (by_stream(watched).into_iter())
            .map(|watch| {
                let (name, kind) = (watch.stream_name.clone(), watch.stream_type);
                let dims = watch.firing_dims(&groups);
                let scoped = StreamInfo::with_type_and_filters(name, kind, dims);
                watch.into_stream_info(scoped)
            })
            .collect()
    }

    #[test]
    fn alert_streams_lead_the_answer_once() {
        struct Case {
            name: &'static str,
            correlated: Option<&'static [&'static str]>,
            watched: Vec<Watched>,
            metrics: &'static [&'static str],
            alert_ids: &'static [&'static str],
            filters: &'static [(&'static str, &'static str)],
        }
        let cases = [
            Case {
                name: "the alert's stream comes first and its correlated copy goes",
                correlated: Some(&["k8s_node_cpu_usage", "system_cpu_utilization"]),
                watched: vec![watched("a", CPU, "n1")],
                metrics: &["system_cpu_utilization", "k8s_node_cpu_usage"],
                alert_ids: &["a"],
                filters: &[("k8s-cluster", "dev"), ("state", "idle")],
            },
            Case {
                name: "two alerts with one query on one stream are one entry",
                correlated: Some(&["k8s_node_cpu_usage"]),
                watched: vec![watched("a", CPU, "n1"), watched("b", CPU, "n2")],
                metrics: &["system_cpu_utilization", "k8s_node_cpu_usage"],
                alert_ids: &["a", "b"],
                filters: &[("k8s-cluster", "dev"), ("state", "idle")],
            },
            Case {
                name: "matchers the queries disagree on are dropped",
                correlated: Some(&[]),
                watched: vec![
                    watched("a", CPU, "n1"),
                    watched("b", "avg(system_cpu_utilization{state='user'})", "n1"),
                ],
                metrics: &["system_cpu_utilization"],
                alert_ids: &["a", "b"],
                filters: &[("k8s-cluster", "dev")],
            },
            Case {
                name: "with no correlated answer the alert streams stand alone",
                correlated: None,
                watched: vec![watched("a", CPU, "n1")],
                metrics: &["system_cpu_utilization"],
                alert_ids: &["a"],
                filters: &[("k8s-cluster", "dev"), ("state", "idle")],
            },
        ];
        for case in cases {
            let found = case.correlated.map(|names| (correlated(names), vec![]));
            let (answer, _) = with_alert_streams(found, entries(case.watched)).unwrap();
            let metrics = &answer.related_streams.metrics;
            let names: Vec<&str> = metrics.iter().map(|s| s.stream_name.as_str()).collect();
            assert_eq!(names, case.metrics, "{}", case.name);
            let ids: Vec<&str> = metrics[0].alerts.iter().map(|a| a.id.as_str()).collect();
            assert_eq!(ids, case.alert_ids, "{}", case.name);
            assert_eq!(metrics[0].filters, map(case.filters), "{}", case.name);
            assert!(
                metrics[1..].iter().all(|s| s.alerts.is_empty()),
                "{}",
                case.name
            );
            assert_eq!(answer.all_streams.len(), metrics.len(), "{}", case.name);
        }
    }

    #[test]
    fn same_named_alerts_on_two_streams_are_two_entries() {
        let mut other = watched("b", "avg(k8s_node_cpu_usage)", "n1");
        other.stream_name = "k8s_node_cpu_usage".to_string();
        other.alert.name = "alert a".to_string();
        let (answer, _) =
            with_alert_streams(None, entries(vec![watched("a", CPU, "n1"), other])).unwrap();
        let alerts: Vec<(&str, &str)> = (answer.related_streams.metrics.iter())
            .flat_map(|s| {
                s.alerts
                    .iter()
                    .map(|a| (s.stream_name.as_str(), a.id.as_str()))
            })
            .collect();
        assert_eq!(
            alerts,
            [("system_cpu_utilization", "a"), ("k8s_node_cpu_usage", "b")]
        );
    }

    #[test]
    fn without_an_incident_the_answer_is_unchanged() {
        let plain = correlated(&["k8s_node_cpu_usage", "system_cpu_utilization"]);
        let (answer, _) = with_alert_streams(Some((plain.clone(), vec![])), vec![]).unwrap();
        assert_eq!(
            serde_json::to_string(&answer).unwrap(),
            serde_json::to_string(&plain).unwrap()
        );
        assert!(with_alert_streams(None, vec![]).is_none());
    }

    #[test]
    fn alert_matchers_are_the_equalities_every_selector_holds() {
        type Case<'a> = (&'a str, &'a str, &'a [(&'a str, &'a str)]);
        let cases: [Case; 6] = [
            ("promql", CPU, &[("state", "idle")]),
            (
                "promql",
                "rate(system_cpu_utilization{state=\"idle\",cpu!=\"0\",host=~\"a.*\"}[5m])",
                &[("state", "idle")],
            ),
            (
                "promql",
                "system_cpu_utilization{state='idle'} / system_cpu_utilization{state='idle',cpu='0'}",
                &[("state", "idle")],
            ),
            ("promql", "up{job='api'} * on() system_cpu_utilization", &[]),
            (
                "sql",
                "SELECT count(*) FROM \"system_cpu_utilization\" WHERE state = 'idle' AND value > 80",
                &[("state", "idle")],
            ),
            (
                "custom",
                "SELECT * FROM \"system_cpu_utilization\" WHERE state = 'idle' OR cpu = '0'",
                &[],
            ),
        ];
        for (query_type, query, want) in cases {
            let want: BTreeMap<String, String> = (want.iter())
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
            let got = query_matchers(query_type, query, "system_cpu_utilization");
            assert_eq!(got, want, "{query}");
        }
    }

    #[test]
    fn firing_dims_are_the_ones_every_firing_agrees_on() {
        let groups = vec![
            FieldAlias::new("k8s-cluster", "K8s Cluster", &["k8s_cluster"]),
            FieldAlias::new("k8s-node-name", "K8s Node", &["k8s_node_name"]),
            FieldAlias::new("service", "Service", &["service_name", "app", "__name__"]),
        ];
        let mut watch = watched("a", CPU, "n1");
        watch.firings[0].extend(map(&[("service_name", ""), ("app", "checkout")]));
        watch.firings.push(map(&[
            ("k8s_cluster", "dev"),
            ("k8s_node_name", "n2"),
            ("__name__", "system_cpu_utilization"),
            ("service_name", " "),
            ("app", "checkout"),
        ]));
        let watch = by_stream(vec![watch]).remove(0);
        assert_eq!(
            watch.firing_dims(&groups),
            map(&[("k8s-cluster", "dev"), ("service", "checkout")]),
            "the node differs, an empty alias gives way to the next, and a metric name never names a service"
        );
        let named = [map(&[("__name__", "up")]), map(&[("__name__", "up")])];
        assert_eq!(metric_named_by(&named).as_deref(), Some("up"));
        let mixed = [map(&[("__name__", "up")]), map(&[])];
        assert_eq!(metric_named_by(&mixed), None);
    }
}
