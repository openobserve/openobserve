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

//! Counts over an org's incidents: the stats route and Insights.

use std::collections::BTreeMap;

use config::meta::alerts::incidents::{SYSTEM_USER_EMAIL, scalar_labels};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, FromQueryResult, JoinType, QueryFilter,
    QueryOrder, QuerySelect, RelationTrait, Select,
    sea_query::{Expr, SimpleExpr},
};
use serde::Serialize;
use utoipa::ToSchema;

use super::{CaseFilter, case_condition, list::AiFilter};
use crate::{
    db::get_orm_client_ro,
    errors,
    table::entity::{alert_incident_alerts, alert_incidents},
};

const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
const TOP_GROUPS: usize = 10;
const LONGEST_OPEN: u64 = 5;
/// Open incidents read at most to group them by cluster, as the cluster is a label.
const CLUSTER_SCAN_MAX: u64 = 20_000;

/// An org's incidents by status and severity.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IncidentCounts {
    pub total: i64,
    /// Open or acknowledged.
    pub unresolved: i64,
    pub acknowledged: i64,
    pub resolved: i64,
    /// Unresolved and assigned to nobody.
    pub unowned_open: i64,
    /// Every incident, resolved ones included.
    pub by_severity: BTreeMap<String, i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ToSchema)]
pub struct IncidentInsights {
    /// The start of a UTC day, microseconds.
    pub from: i64,
    pub to: i64,
    /// Now, whatever the days asked for.
    pub open: OpenInsights,
    /// Incidents opened on each UTC day, empty days included.
    pub new_per_day: Vec<DayCount>,
    pub resolved: ResolvedInsights,
}

/// Open and acknowledged incidents.
#[derive(Clone, Debug, Default, PartialEq, Serialize, ToSchema)]
pub struct OpenInsights {
    pub total: i64,
    pub unowned: i64,
    pub acknowledged: i64,
    pub by_severity: BTreeMap<String, i64>,
    /// By latest analysis; one that completed without an outcome is in no group.
    pub by_ai: BTreeMap<String, i64>,
    /// The alerts that opened the most of them.
    pub by_alert: Vec<AlertCount>,
    /// The clusters with the most of them; an incident without a cluster is in no group.
    pub by_cluster: Vec<ClusterCount>,
    /// More were open than the clusters were counted over.
    pub by_cluster_cut: bool,
    /// Open the longest first.
    pub longest: Vec<LongestOpen>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ToSchema)]
pub struct AlertCount {
    pub alert_id: String,
    /// As its latest firing here called it.
    pub alert_name: Option<String>,
    pub count: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, ToSchema)]
pub struct ClusterCount {
    pub cluster: String,
    /// The label that names it, for a label filter; absent when its incidents use several.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    pub count: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, FromQueryResult, ToSchema)]
pub struct LongestOpen {
    pub id: String,
    pub title: Option<String>,
    pub severity: String,
    pub created_at: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
pub struct DayCount {
    pub day_start: i64,
    pub count: i64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct ResolvedInsights {
    pub total: i64,
    pub automatic: i64,
    pub by_person: i64,
    /// Closed before the closer was recorded.
    pub not_recorded: i64,
}

pub async fn stats(org_id: &str, cases: CaseFilter) -> Result<IncidentCounts, errors::Error> {
    stats_with(get_orm_client_ro().await, org_id, cases).await
}

/// [`stats`] on a given connection.
pub async fn stats_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    cases: CaseFilter,
) -> Result<IncidentCounts, errors::Error> {
    let scope = Condition::all()
        .add(alert_incidents::Column::OrgId.eq(org_id))
        .add_option(case_condition(cases));
    let mut counts = IncidentCounts::default();
    for (status, severity, all, owned) in status_severity_counts(conn, scope).await? {
        counts.total += all;
        *counts.by_severity.entry(severity).or_default() += all;
        if status == "resolved" {
            counts.resolved += all;
            continue;
        }
        counts.unresolved += all;
        counts.unowned_open += all - owned;
        if status == "acknowledged" {
            counts.acknowledged += all;
        }
    }
    Ok(counts)
}

/// Insights over the last `days` UTC days up to `now`, today included; security cases are left
/// out. An incident's cluster is its first group value under one of `cluster_keys`.
pub async fn insights(
    org_id: &str,
    now: i64,
    days: u32,
    cluster_keys: &[String],
) -> Result<IncidentInsights, errors::Error> {
    insights_with(get_orm_client_ro().await, org_id, now, days, cluster_keys).await
}

/// [`insights`] on a given connection.
pub async fn insights_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    now: i64,
    days: u32,
    cluster_keys: &[String],
) -> Result<IncidentInsights, errors::Error> {
    let from = window_start(now, days);
    let scope = Condition::all()
        .add(alert_incidents::Column::OrgId.eq(org_id))
        .add_option(case_condition(CaseFilter::NoCases));
    let opened = opened_per_day(conn, scope.clone(), (from, now)).await?;
    Ok(IncidentInsights {
        from,
        to: now,
        open: open_insights(conn, org_id, scope.clone(), cluster_keys).await?,
        new_per_day: fill_days(from, now, &opened),
        resolved: resolved_insights(conn, scope, (from, now)).await?,
    })
}

fn window_start(now: i64, days: u32) -> i64 {
    let today = now - now.rem_euclid(DAY_MICROS);
    today - (i64::from(days) - 1).max(0) * DAY_MICROS
}

/// One entry for every day from `from` to `to`; `counted` holds the days with incidents.
fn fill_days(from: i64, to: i64, counted: &BTreeMap<i64, i64>) -> Vec<DayCount> {
    let days = from.div_euclid(DAY_MICROS)..=to.div_euclid(DAY_MICROS);
    days.map(|day| DayCount {
        day_start: day * DAY_MICROS,
        count: counted.get(&day).copied().unwrap_or_default(),
    })
    .collect()
}

/// `(status, severity, incidents, incidents with an owner)`.
async fn status_severity_counts<C: ConnectionTrait>(
    conn: &C,
    scope: Condition,
) -> Result<Vec<(String, String, i64, i64)>, errors::Error> {
    Ok(alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Status)
        .column(alert_incidents::Column::Severity)
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .column_as(alert_incidents::Column::AssignedTo.count(), "owned")
        .filter(scope)
        .group_by(alert_incidents::Column::Status)
        .group_by(alert_incidents::Column::Severity)
        .into_tuple()
        .all(conn)
        .await?)
}

/// The scope's unresolved incidents, as the partial index on them is written.
fn unresolved(scope: Condition) -> Select<alert_incidents::Entity> {
    // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
    alert_incidents::Entity::find()
        .select_only()
        .filter(
            Expr::col(alert_incidents::Column::Status).ne(SimpleExpr::Constant("resolved".into())),
        )
        .filter(scope)
}

async fn open_insights<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: Condition,
    cluster_keys: &[String],
) -> Result<OpenInsights, errors::Error> {
    let mut open = OpenInsights::default();
    let not_resolved = scope
        .clone()
        .add(alert_incidents::Column::Status.ne("resolved"));
    for (status, severity, all, owned) in status_severity_counts(conn, not_resolved).await? {
        open.total += all;
        open.unowned += all - owned;
        *open.by_severity.entry(severity).or_default() += all;
        if status == "acknowledged" {
            open.acknowledged += all;
        }
    }
    open.by_ai = by_ai(conn, scope.clone()).await?;
    open.by_alert = by_alert(conn, org_id, scope.clone()).await?;
    (open.by_cluster, open.by_cluster_cut) =
        by_cluster(conn, scope.clone(), cluster_keys, CLUSTER_SCAN_MAX).await?;
    open.longest = unresolved(scope)
        .columns([
            alert_incidents::Column::Id,
            alert_incidents::Column::Title,
            alert_incidents::Column::Severity,
            alert_incidents::Column::CreatedAt,
        ])
        .order_by_asc(alert_incidents::Column::CreatedAt)
        .order_by_asc(alert_incidents::Column::Id)
        .limit(LONGEST_OPEN)
        .into_model()
        .all(conn)
        .await?;
    Ok(open)
}

async fn by_ai<C: ConnectionTrait>(
    conn: &C,
    scope: Condition,
) -> Result<BTreeMap<String, i64>, errors::Error> {
    type Group = (Option<String>, Option<String>, Option<String>, i64);
    let counted: Vec<Group> = unresolved(scope)
        .column(alert_incidents::Column::RcaState)
        .column(alert_incidents::Column::RcaOutcome)
        .column(alert_incidents::Column::RcaOffReason)
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .group_by(alert_incidents::Column::RcaState)
        .group_by(alert_incidents::Column::RcaOutcome)
        .group_by(alert_incidents::Column::RcaOffReason)
        .into_tuple()
        .all(conn)
        .await?;
    let mut groups: BTreeMap<String, i64> = AiFilter::ALL
        .map(|group| (group.as_str().to_string(), 0))
        .into();
    for (state, outcome, off_reason, n) in counted {
        let group = AiFilter::of(state.as_deref(), outcome.as_deref(), off_reason.as_deref());
        if let Some(group) = group {
            *groups.entry(group.as_str().to_string()).or_default() += n;
        }
    }
    Ok(groups)
}

async fn by_alert<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: Condition,
) -> Result<Vec<AlertCount>, errors::Error> {
    let counted: Vec<(String, i64)> = unresolved(scope)
        .column(alert_incidents::Column::OpeningAlertId)
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .filter(alert_incidents::Column::OpeningAlertId.is_not_null())
        .group_by(alert_incidents::Column::OpeningAlertId)
        .order_by_desc(alert_incidents::Column::Id.count())
        .order_by_asc(alert_incidents::Column::OpeningAlertId)
        .limit(TOP_GROUPS as u64)
        .into_tuple()
        .all(conn)
        .await?;
    let mut alerts = Vec::with_capacity(counted.len());
    for (alert_id, count) in counted {
        alerts.push(AlertCount {
            alert_name: alert_name(conn, org_id, &alert_id).await?,
            alert_id,
            count,
        });
    }
    Ok(alerts)
}

async fn alert_name<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
) -> Result<Option<String>, errors::Error> {
    Ok(alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertName)
        .join(
            JoinType::InnerJoin,
            alert_incident_alerts::Relation::Incident.def(),
        )
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .order_by_desc(alert_incident_alerts::Column::AlertFiredAt)
        .into_tuple()
        .one(conn)
        .await?)
}

/// The largest clusters among the newest `scan_max` open incidents, and whether more were open.
async fn by_cluster<C: ConnectionTrait>(
    conn: &C,
    scope: Condition,
    cluster_keys: &[String],
    scan_max: u64,
) -> Result<(Vec<ClusterCount>, bool), errors::Error> {
    if cluster_keys.is_empty() {
        return Ok((Vec::new(), false));
    }
    let mut rows: Vec<serde_json::Value> = unresolved(scope)
        .column(alert_incidents::Column::GroupValues)
        .order_by_desc(alert_incidents::Column::CreatedAt)
        .order_by_desc(alert_incidents::Column::Id)
        .limit(scan_max.saturating_add(1))
        .into_tuple()
        .all(conn)
        .await?;
    let scan_max = usize::try_from(scan_max).unwrap_or(usize::MAX);
    let cut = rows.len() > scan_max;
    rows.truncate(scan_max);
    let mut counts: BTreeMap<String, (i64, Option<&String>)> = BTreeMap::new();
    for group_values in &rows {
        let mut labels = scalar_labels(group_values);
        let named = cluster_keys
            .iter()
            .find_map(|key| Some((key, labels.remove(key)?)));
        if let Some((key, cluster)) = named {
            let (count, only_key) = counts.entry(cluster).or_insert((0, Some(key)));
            *count += 1;
            *only_key = only_key.filter(|only| *only == key);
        }
    }
    let mut clusters: Vec<ClusterCount> = counts
        .into_iter()
        .map(|(cluster, (count, key))| ClusterCount {
            cluster,
            key: key.cloned(),
            count,
        })
        .collect();
    // Stable, so equal clusters stay in name order.
    clusters.sort_by_key(|cluster| std::cmp::Reverse(cluster.count));
    clusters.truncate(TOP_GROUPS);
    Ok((clusters, cut))
}

/// Incidents opened in `[from, to]` by day number since the epoch.
async fn opened_per_day<C: ConnectionTrait>(
    conn: &C,
    scope: Condition,
    (from, to): (i64, i64),
) -> Result<BTreeMap<i64, i64>, errors::Error> {
    Ok(opened_per_day_query(scope, (from, to))
        .into_tuple::<(i64, i64)>()
        .all(conn)
        .await?
        .into_iter()
        .collect())
}

fn opened_per_day_query(
    scope: Condition,
    (from, to): (i64, i64),
) -> Select<alert_incidents::Entity> {
    // Inlined, not bound: PostgreSQL takes two binds for two values and refuses the GROUP BY.
    let day =
        Expr::col(alert_incidents::Column::CreatedAt).div(SimpleExpr::Constant(DAY_MICROS.into()));
    alert_incidents::Entity::find()
        .select_only()
        .column_as(day.clone(), "day")
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .filter(scope)
        .filter(alert_incidents::Column::CreatedAt.between(from, to))
        .group_by(day)
}

async fn resolved_insights<C: ConnectionTrait>(
    conn: &C,
    scope: Condition,
    (from, to): (i64, i64),
) -> Result<ResolvedInsights, errors::Error> {
    let counted: Vec<(Option<String>, i64)> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::ResolvedBy)
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .filter(scope)
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::ResolvedAt.between(from, to))
        .group_by(alert_incidents::Column::ResolvedBy)
        .into_tuple()
        .all(conn)
        .await?;
    let mut resolved = ResolvedInsights::default();
    for (by, n) in counted {
        resolved.total += n;
        match by.as_deref() {
            Some(SYSTEM_USER_EMAIL) => resolved.automatic += n,
            Some(_) => resolved.by_person += n,
            None => resolved.not_recorded += n,
        }
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ActiveModelTrait, DatabaseConnection, DbBackend, QueryTrait, Set};
    use serde_json::json;

    use super::{
        super::{
            new_incident,
            tests::{drop_kind_schema, kind_backends, link_at},
        },
        *,
    };

    const ORG: &str = "acme";
    /// Noon of a UTC day.
    const NOW: i64 = 20_000 * DAY_MICROS + DAY_MICROS / 2;

    fn row(id: &str, status: &str, severity: &str, at: i64) -> alert_incidents::ActiveModel {
        let mut row = new_incident(ORG, severity, json!({}), "k", (at, at), None, None, None);
        row.id = Set(id.to_string());
        row.status = Set(status.to_string());
        row.created_at = Set(at);
        row
    }

    async fn put(db: &DatabaseConnection, rows: Vec<alert_incidents::ActiveModel>) {
        for row in rows {
            row.insert(db).await.unwrap();
        }
    }

    #[test]
    fn a_day_is_inlined_in_the_select_and_the_group_by_on_both_backends() {
        let scope = Condition::all().add(alert_incidents::Column::OrgId.eq(ORG));
        let query = opened_per_day_query(scope, (1, 2));
        let postgres = query.build(DbBackend::Postgres).sql;
        assert_eq!(
            postgres,
            r#"SELECT "created_at" / 86400000000 AS "day", COUNT("alert_incidents"."id") AS "incidents" FROM "alert_incidents" WHERE "alert_incidents"."org_id" = $1 AND ("alert_incidents"."created_at" BETWEEN $2 AND $3) GROUP BY "created_at" / 86400000000"#
        );
        let sqlite = query.build(DbBackend::Sqlite).sql;
        assert_eq!(sqlite.matches("86400000000").count(), 2, "{sqlite}");
    }

    #[test]
    fn a_window_covers_whole_utc_days_and_fills_the_empty_ones() {
        let from = window_start(NOW, 7);
        assert_eq!(from, 19_994 * DAY_MICROS);
        assert_eq!(window_start(20_000 * DAY_MICROS, 1), 20_000 * DAY_MICROS);
        let days = fill_days(from, NOW, &[(19_995, 4)].into());
        let counts: Vec<i64> = days.iter().map(|day| day.count).collect();
        assert_eq!(counts, [0, 4, 0, 0, 0, 0, 0]);
        assert_eq!(days[6].day_start, 20_000 * DAY_MICROS);
    }

    #[tokio::test]
    async fn stats_count_real_totals_and_unresolved_incidents_without_an_owner() {
        for (name, db, schema) in kind_backends().await {
            let mut owned = row("b", "acknowledged", "P1", 1);
            owned.assigned_to = Set(Some("ana@example.com".to_string()));
            let mut case = row("case", "open", "P1", 1);
            case.security_case = Set(true);
            let mut elsewhere = row("other", "open", "P1", 1);
            elsewhere.org_id = Set("other".to_string());
            put(
                &db,
                vec![
                    row("a", "open", "P1", 1),
                    owned,
                    row("c", "acknowledged", "P3", 1),
                    row("d", "resolved", "P1", 1),
                    case,
                    elsewhere,
                ],
            )
            .await;
            let counts = stats_with(&db, ORG, CaseFilter::NoCases).await.unwrap();
            let expected = IncidentCounts {
                total: 4,
                unresolved: 3,
                acknowledged: 2,
                resolved: 1,
                unowned_open: 2,
                by_severity: [("P1".to_string(), 3), ("P3".to_string(), 1)].into(),
            };
            assert_eq!(counts, expected, "{name}");
            let all = stats_with(&db, ORG, CaseFilter::All).await.unwrap();
            assert_eq!((all.total, all.unowned_open), (5, 3), "{name}");
            let none = stats_with(&db, "nobody", CaseFilter::All).await.unwrap();
            assert_eq!(none, IncidentCounts::default(), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn insights_group_the_open_incidents() {
        for (name, db, schema) in kind_backends().await {
            let opened = |id: &str, at: i64, values: serde_json::Value, state: Option<&str>| {
                let mut row = row(id, "open", "P2", at);
                row.group_values = Set(values);
                row.opening_alert_id = Set(Some("a1".to_string()));
                row.rca_state = Set(state.map(str::to_string));
                row
            };
            let mut found = opened("a", 3, json!({"k8s-cluster": "prod"}), Some("completed"));
            found.rca_outcome = Set(Some("root_cause_identified".to_string()));
            let legacy = opened("b", 2, json!({"cluster": "prod"}), Some("completed"));
            let mut acknowledged = opened("c", 1, json!({"cluster": "dev"}), None);
            acknowledged.rca_off_reason = Set(Some("start_failed".to_string()));
            acknowledged.status = Set("acknowledged".to_string());
            acknowledged.assigned_to = Set(Some("ana@example.com".to_string()));
            acknowledged.opening_alert_id = Set(Some("a2".to_string()));
            let mut case = opened("case", 1, json!({"cluster": "dev"}), None);
            case.security_case = Set(true);
            put(
                &db,
                vec![found, legacy, acknowledged, case, row("d", "open", "P1", 4)],
            )
            .await;
            link_at(&db, "a", "a1", "alert", 1).await;

            let keys = ["k8s-cluster".to_string(), "cluster".to_string()];
            let open = insights_with(&db, ORG, NOW, 7, &keys).await.unwrap().open;
            assert_eq!(
                (open.total, open.unowned, open.acknowledged),
                (4, 3, 1),
                "{name}"
            );
            assert_eq!(open.by_severity["P2"], 3, "{name}");
            let by_ai: Vec<(&str, i64)> =
                open.by_ai.iter().map(|(k, n)| (k.as_str(), *n)).collect();
            assert_eq!(
                by_ai,
                [
                    ("failed", 1),
                    ("inconclusive", 0),
                    ("not_run", 1),
                    ("root_cause", 1),
                    ("running", 0)
                ],
                "{name}"
            );
            let alerts: Vec<_> = open
                .by_alert
                .iter()
                .map(|a| (a.alert_id.as_str(), a.alert_name.as_deref(), a.count))
                .collect();
            assert_eq!(alerts, [("a1", Some("a1"), 2), ("a2", None, 1)], "{name}");
            let clusters: Vec<_> = open
                .by_cluster
                .iter()
                .map(|c| (c.cluster.as_str(), c.key.as_deref(), c.count))
                .collect();
            let expected = [("prod", None, 2), ("dev", Some("cluster"), 1)];
            assert_eq!(clusters, expected, "{name}");
            assert!(!open.by_cluster_cut, "{name}");
            let longest: Vec<&str> = open.longest.iter().map(|i| i.id.as_str()).collect();
            assert_eq!(longest, ["c", "b", "a", "d"], "{name}");

            let scope = Condition::all().add(alert_incidents::Column::OrgId.eq(ORG));
            let (_, cut) = by_cluster(&db, scope, &keys, 2).await.unwrap();
            assert!(cut, "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn insights_count_openings_per_day_and_who_resolved() {
        for (name, db, schema) in kind_backends().await {
            let from = window_start(NOW, 7);
            let closed = |id: &str, at: i64, by: Option<&str>| {
                let mut row = row(id, "resolved", "P2", from - 1);
                row.resolved_at = Set(Some(at));
                row.resolved_by = Set(by.map(str::to_string));
                row
            };
            put(
                &db,
                vec![
                    row("a", "open", "P1", from),
                    row("b", "open", "P1", NOW),
                    row("c", "open", "P1", NOW - 1),
                    row("early", "open", "P1", from - 1),
                    row("later", "open", "P1", NOW + 1),
                    closed("r1", from, Some(SYSTEM_USER_EMAIL)),
                    closed("r2", NOW, Some("ana@example.com")),
                    closed("r3", NOW, Some("bo@example.com")),
                    closed("r4", NOW, None),
                    closed("r5", from - 1, None),
                ],
            )
            .await;
            let insights = insights_with(&db, ORG, NOW, 7, &[]).await.unwrap();
            assert_eq!((insights.from, insights.to), (from, NOW), "{name}");
            let counts: Vec<i64> = insights.new_per_day.iter().map(|d| d.count).collect();
            assert_eq!(counts, [1, 0, 0, 0, 0, 0, 2], "{name}");
            let expected = ResolvedInsights {
                total: 4,
                automatic: 1,
                by_person: 2,
                not_recorded: 1,
            };
            assert_eq!(insights.resolved, expected, "{name}");
            drop_kind_schema(schema).await;
        }
    }
}
