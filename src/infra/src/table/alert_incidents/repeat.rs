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

//! Incidents one alert keeps opening on one target, counted by their `repeat_key`.

use std::collections::{BTreeMap, HashMap};

use config::meta::{
    alerts::incidents::{IncidentRepeat, RecordedCause, repeat_key, repeat_target},
    oncall::ResolutionCause,
};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, FromQueryResult, QueryFilter, QueryOrder,
    QuerySelect, Set,
    sea_query::{Alias, Expr, Func, Order, Query, SelectStatement, SimpleExpr, WindowStatement},
};

use super::list::{
    IncidentFilter, IncidentSort, PageRead, SortOrder, base_condition, read_page, sort_columns,
    sort_condition,
};
use crate::{
    db::get_orm_client_ro,
    errors,
    table::entity::{alert_incident_alerts, alert_incidents},
};

/// How far back an incident's earlier openings count by default.
pub const REPEAT_WINDOW_DAYS: i64 = 30;
/// Repeat keys bound per query.
const KEYS_CHUNK: usize = 500;
/// The newest causes read per group: one may be the asking incident's own.
const CAUSES_PER_KEY: i64 = 2;

/// Groups of incidents with one repeat key, more than one of them opened since `since`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecurringQuery {
    pub since: i64,
    /// Kept by each group's latest incident.
    pub filter: IncidentFilter,
    /// Of the latest incidents; by how many the group has when absent.
    pub sort: Option<IncidentSort>,
    pub order: SortOrder,
    pub limit: u64,
    pub offset: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RecurringRow {
    /// Without `topology_context`.
    pub latest: alert_incidents::Model,
    /// Incidents of the group opened since the query's `since`.
    pub count: i64,
    /// The newest cause recorded on any of the group's incidents, however long ago.
    pub last_cause: Option<RecordedCause>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RecurringPage {
    pub rows: Vec<RecurringRow>,
    /// Groups, not incidents.
    pub total: u64,
    /// Groups by their latest incident's severity, as
    /// [`super::list::IncidentPage::severity_counts`].
    pub severity_counts: BTreeMap<String, u64>,
    /// As [`super::list::IncidentPage::labels_cut`].
    pub labels_cut: bool,
}

/// The alert that opened an incident, and its repeat key.
pub(super) struct Opener {
    alert_id: String,
    repeat_key: String,
}

impl Opener {
    pub(super) fn of(
        alert_id: &str,
        group_values: &serde_json::Value,
        first_labels: Option<&str>,
    ) -> Self {
        Self {
            alert_id: alert_id.to_string(),
            repeat_key: repeat_key(alert_id, &repeat_target(group_values, first_labels)),
        }
    }

    pub(super) fn mark(self, row: &mut alert_incidents::ActiveModel) {
        row.opening_alert_id = Set(Some(self.alert_id));
        row.repeat_key = Set(Some(self.repeat_key));
    }
}

#[derive(FromQueryResult)]
struct Place {
    id: String,
    repeat_key: String,
    position: i64,
    incidents: i64,
}

#[derive(FromQueryResult)]
struct Closed {
    id: String,
    repeat_key: String,
    resolve_cause: String,
    resolve_note: Option<String>,
    resolved_by: Option<String>,
    resolved_at: i64,
}

/// The `since` of the last `days` before `now`.
pub fn window_start(now: i64, days: i64) -> i64 {
    now - days * 24 * 60 * 60 * 1_000_000
}

pub async fn recurring(
    org_id: &str,
    query: &RecurringQuery,
) -> Result<RecurringPage, errors::Error> {
    recurring_with(get_orm_client_ro().await, org_id, query).await
}

/// [`recurring`] on a given connection.
pub async fn recurring_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    query: &RecurringQuery,
) -> Result<RecurringPage, errors::Error> {
    recurring_scan_with(conn, org_id, query, super::list::LABEL_SCAN_MAX).await
}

/// How often each of `incidents` has come back since `since`, by incident id; security cases and
/// incidents opened before `since` are absent.
pub async fn seen_before(
    org_id: &str,
    incidents: &[alert_incidents::Model],
    since: i64,
) -> Result<HashMap<String, IncidentRepeat>, errors::Error> {
    seen_before_with(get_orm_client_ro().await, org_id, incidents, since).await
}

/// [`seen_before`] on a given connection.
pub async fn seen_before_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    incidents: &[alert_incidents::Model],
    since: i64,
) -> Result<HashMap<String, IncidentRepeat>, errors::Error> {
    let keyed: Vec<(&str, &str)> = incidents
        .iter()
        .filter(|incident| incident.created_at >= since)
        .filter_map(|incident| Some((incident.id.as_str(), incident.repeat_key.as_deref()?)))
        .collect();
    let mut seen = HashMap::with_capacity(keyed.len());
    for chunk in keyed.chunks(KEYS_CHUNK) {
        let (ids, keys): (Vec<&str>, Vec<&str>) = chunk.iter().copied().unzip();
        let backend = conn.get_database_backend();
        let places = Place::find_by_statement(backend.build(&places(org_id, &ids, &keys, since)))
            .all(conn)
            .await?;
        let causes = newest_causes(conn, org_id, &keys).await?;
        for place in places {
            let last_cause = causes
                .get(&place.repeat_key)
                .and_then(|causes| causes.iter().find(|cause| cause.incident_id != place.id))
                .cloned();
            let repeat = IncidentRepeat {
                count: place.incidents,
                position: place.position,
                since,
                last_cause,
            };
            seen.insert(place.id, repeat);
        }
    }
    Ok(seen)
}

/// The incident's first linked firing.
pub(super) async fn first_firing<C: ConnectionTrait>(
    conn: &C,
    incident_id: &str,
) -> Result<Option<alert_incident_alerts::Model>, errors::Error> {
    Ok(alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .order_by_asc(alert_incident_alerts::Column::CreatedAt)
        .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
        .order_by_asc(alert_incident_alerts::Column::AlertId)
        .one(conn)
        .await?)
}

async fn recurring_scan_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    query: &RecurringQuery,
    scan_max: u64,
) -> Result<RecurringPage, errors::Error> {
    let order = match query.sort {
        Some(sort) => sort_columns(sort, query.order, &query.filter.statuses),
        None => {
            let mut order = vec![(group_size(query.since), query.order.into())];
            order.extend(sort_columns(IncidentSort::LastAlert, SortOrder::Desc, &[]));
            order
        }
    };
    let read = PageRead {
        condition: base_condition(org_id, &query.filter)
            .add(latest_of_several(query.since))
            .add_option(query.sort.and_then(sort_condition)),
        severities: &query.filter.severities,
        labels: &query.filter.labels,
        order,
        limit: query.limit,
        offset: query.offset,
    };
    let page = read_page(conn, &read, scan_max).await?;
    let keys: Vec<&str> = page
        .rows
        .iter()
        .filter_map(|row| row.repeat_key.as_deref())
        .collect();
    let counts = group_sizes(conn, org_id, &keys, query.since).await?;
    let causes = newest_causes(conn, org_id, &keys).await?;
    let rows = page
        .rows
        .into_iter()
        .map(|latest| {
            let key = latest.repeat_key.as_deref().unwrap_or_default();
            RecurringRow {
                count: counts.get(key).copied().unwrap_or_default(),
                last_cause: causes.get(key).and_then(|causes| causes.first()).cloned(),
                latest,
            }
        })
        .collect();
    Ok(RecurringPage {
        rows,
        total: page.total,
        severity_counts: page.severity_counts,
        labels_cut: page.labels_cut,
    })
}

/// Selects nothing yet from the outer incident's group, itself included, under another name. An
/// incident that became a security case keeps its key, so cases are left out here and below.
fn group_mates() -> SelectStatement {
    use alert_incidents::Column;
    Query::select()
        .from_as(alert_incidents::Entity, Alias::new("mate"))
        .and_where(of_mate(Column::OrgId).equals(own(Column::OrgId)))
        .and_where(of_mate(Column::RepeatKey).equals(own(Column::RepeatKey)))
        .and_where(of_mate(Column::SecurityCase).eq(false))
        .to_owned()
}

fn of_mate(column: alert_incidents::Column) -> Expr {
    Expr::col((Alias::new("mate"), column))
}

fn own(column: alert_incidents::Column) -> (alert_incidents::Entity, alert_incidents::Column) {
    (alert_incidents::Entity, column)
}

fn group_size(since: i64) -> SimpleExpr {
    let mates = group_mates()
        .expr(of_mate(alert_incidents::Column::Id).count())
        .and_where(of_mate(alert_incidents::Column::CreatedAt).gte(since))
        .to_owned();
    SimpleExpr::SubQuery(None, Box::new(mates.into_sub_query_statement()))
}

/// The newest incident of each group with another one since `since`.
fn latest_of_several(since: i64) -> Condition {
    use alert_incidents::Column;
    let newer = Condition::any()
        .add(of_mate(Column::CreatedAt).gt(Expr::col(own(Column::CreatedAt))))
        .add(
            Condition::all()
                .add(of_mate(Column::CreatedAt).equals(own(Column::CreatedAt)))
                .add(of_mate(Column::Id).gt(Expr::col(own(Column::Id)))),
        );
    let newer = group_mates()
        .expr(Expr::val(1))
        // Implied by `newer`; without it the OR gives the group's index no range to read.
        .and_where(of_mate(Column::CreatedAt).gte(Expr::col(own(Column::CreatedAt))))
        .cond_where(newer)
        .to_owned();
    let another = group_mates()
        .expr(Expr::val(1))
        .and_where(of_mate(Column::Id).ne(Expr::col(own(Column::Id))))
        .and_where(of_mate(Column::CreatedAt).gte(since))
        .to_owned();
    Condition::all()
        .add(Column::RepeatKey.is_not_null())
        .add(Column::SecurityCase.eq(false))
        .add(Column::CreatedAt.gte(since))
        .add(Expr::exists(newer).not())
        .add(Expr::exists(another))
}

async fn group_sizes<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    keys: &[&str],
    since: i64,
) -> Result<HashMap<String, i64>, errors::Error> {
    let mut sizes = HashMap::with_capacity(keys.len());
    for chunk in keys.chunks(KEYS_CHUNK) {
        let counted: Vec<(String, i64)> = alert_incidents::Entity::find()
            .select_only()
            .column(alert_incidents::Column::RepeatKey)
            .column_as(alert_incidents::Column::Id.count(), "incidents")
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::RepeatKey.is_in(chunk.iter().copied()))
            .filter(alert_incidents::Column::SecurityCase.eq(false))
            .filter(alert_incidents::Column::CreatedAt.gte(since))
            .group_by(alert_incidents::Column::RepeatKey)
            .into_tuple()
            .all(conn)
            .await?;
        sizes.extend(counted);
    }
    Ok(sizes)
}

/// Each asked incident's place in its group; the group is numbered before the ids are picked.
fn places(org_id: &str, ids: &[&str], keys: &[&str], since: i64) -> SelectStatement {
    use alert_incidents::Column;
    let group = || WindowStatement::partition_by(Column::RepeatKey);
    let by_time = group()
        .order_by(Column::CreatedAt, Order::Asc)
        .order_by(Column::Id, Order::Asc)
        .to_owned();
    let row_number = Func::cust(Alias::new("ROW_NUMBER"));
    let ranked = Query::select()
        .columns([Column::Id, Column::RepeatKey])
        .expr_window_as(row_number, by_time, Alias::new("position"))
        .expr_window_as(
            Expr::col(Column::Id).count(),
            group(),
            Alias::new("incidents"),
        )
        .from(alert_incidents::Entity)
        .and_where(Expr::col(Column::OrgId).eq(org_id))
        .and_where(Expr::col(Column::RepeatKey).is_in(keys.iter().copied()))
        .and_where(Expr::col(Column::SecurityCase).eq(false))
        .and_where(Expr::col(Column::CreatedAt).gte(since))
        .to_owned();
    Query::select()
        .columns([Column::Id, Column::RepeatKey])
        .columns([Alias::new("position"), Alias::new("incidents")])
        .from_subquery(ranked, Alias::new("ranked"))
        .and_where(Expr::col(Column::Id).is_in(ids.iter().copied()))
        .to_owned()
}

fn causes_query(org_id: &str, keys: &[&str]) -> SelectStatement {
    use alert_incidents::Column;
    let read = [
        Column::Id,
        Column::RepeatKey,
        Column::ResolveCause,
        Column::ResolveNote,
        Column::ResolvedBy,
        Column::ResolvedAt,
    ];
    let newest_first = WindowStatement::partition_by(Column::RepeatKey)
        .order_by(Column::ResolvedAt, Order::Desc)
        .order_by(Column::Id, Order::Desc)
        .to_owned();
    let row_number = Func::cust(Alias::new("ROW_NUMBER"));
    let ranked = Query::select()
        .columns(read)
        .expr_window_as(row_number, newest_first, Alias::new("place"))
        .from(alert_incidents::Entity)
        .and_where(Expr::col(Column::OrgId).eq(org_id))
        .and_where(Expr::col(Column::RepeatKey).is_in(keys.iter().copied()))
        .and_where(Expr::col(Column::SecurityCase).eq(false))
        .and_where(Expr::col(Column::ResolvedAt).is_not_null())
        .and_where(Expr::col(Column::ResolveCause).is_in(ResolutionCause::ALL.map(|c| c.as_str())))
        .to_owned();
    Query::select()
        .columns(read)
        .from_subquery(ranked, Alias::new("ranked"))
        .and_where(Expr::col(Alias::new("place")).lte(CAUSES_PER_KEY))
        .order_by(Column::RepeatKey, Order::Asc)
        .order_by(Alias::new("place"), Order::Asc)
        .to_owned()
}

/// The newest recorded causes of each group, newest first.
async fn newest_causes<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    keys: &[&str],
) -> Result<HashMap<String, Vec<RecordedCause>>, errors::Error> {
    let mut causes: HashMap<String, Vec<RecordedCause>> = HashMap::new();
    for chunk in keys.chunks(KEYS_CHUNK) {
        let statement = conn
            .get_database_backend()
            .build(&causes_query(org_id, chunk));
        for closed in Closed::find_by_statement(statement).all(conn).await? {
            let Some(cause) = ResolutionCause::from_str_opt(&closed.resolve_cause) else {
                continue;
            };
            causes
                .entry(closed.repeat_key)
                .or_default()
                .push(RecordedCause {
                    incident_id: closed.id,
                    cause,
                    note: closed.resolve_note,
                    by: closed.resolved_by,
                    at: closed.resolved_at,
                });
        }
    }
    Ok(causes)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ActiveModelTrait, DatabaseConnection};
    use serde_json::json;

    use super::{
        super::{
            FirstAlert, Opening, create_with_first_alert_with, link_firing, new_incident,
            tests::{drop_kind_schema, kind_backends},
        },
        *,
    };

    const ORG: &str = "acme";
    const ALERT: FirstAlert<'static> = FirstAlert {
        alert_id: "a1",
        alert_name: "OOM",
        alert_kind: "alert",
        correlation_reason: "alert_id",
        labels: Some(r#"{"host":"h1"}"#),
        row_labels: None,
        severity: None,
    };

    /// An incident of group `key` opened at `at`, resolved with `cause` when one is given.
    async fn grouped(
        db: &DatabaseConnection,
        id: &str,
        key: &str,
        at: i64,
        cause: Option<&str>,
    ) -> alert_incidents::Model {
        let mut row = new_incident(ORG, "P2", json!({}), "service", (at, at), None, None, None);
        row.id = Set(id.to_string());
        row.created_at = Set(at);
        row.opening_alert_id = Set(Some("a1".to_string()));
        row.repeat_key = Set(Some(key.to_string()));
        if let Some(cause) = cause {
            row.status = Set("resolved".to_string());
            row.resolved_at = Set(Some(at + 1));
            row.resolved_by = Set(Some("ana@example.com".to_string()));
            row.resolve_cause = Set(Some(cause.to_string()));
            row.resolve_note = Set(Some(format!("note of {id}")));
        }
        row.insert(db).await.unwrap()
    }

    fn since(since: i64) -> RecurringQuery {
        RecurringQuery {
            since,
            limit: 20,
            ..Default::default()
        }
    }

    async fn found(db: &DatabaseConnection, query: &RecurringQuery) -> Vec<(String, i64)> {
        let page = recurring_with(db, ORG, query).await.unwrap();
        page.rows
            .into_iter()
            .map(|row| (row.latest.id, row.count))
            .collect()
    }

    fn pairs(expected: &[(&str, i64)]) -> Vec<(String, i64)> {
        expected
            .iter()
            .map(|(id, n)| (id.to_string(), *n))
            .collect()
    }

    #[tokio::test]
    async fn a_group_is_listed_once_by_its_latest_incident_the_largest_group_first() {
        for (name, db, schema) in kind_backends().await {
            for (id, key, at) in [
                ("x1", "x", 10),
                ("x2", "x", 20),
                ("y1", "y", 5),
                ("y2", "y", 11),
                ("y3", "y", 11),
                ("lone", "z", 30),
            ] {
                grouped(&db, id, key, at, None).await;
            }
            let mut elsewhere: alert_incidents::ActiveModel =
                grouped(&db, "other", "z", 31, None).await.into();
            elsewhere.org_id = Set("other".to_string());
            elsewhere.update(&db).await.unwrap();

            assert_eq!(
                found(&db, &since(0)).await,
                pairs(&[("y3", 3), ("x2", 2)]),
                "{name}"
            );
            let by_alert_time = RecurringQuery {
                sort: Some(IncidentSort::LastAlert),
                ..since(0)
            };
            assert_eq!(
                found(&db, &by_alert_time).await,
                pairs(&[("x2", 2), ("y3", 3)]),
                "{name}"
            );
            let second = RecurringQuery {
                limit: 1,
                offset: 1,
                ..since(0)
            };
            let page = recurring_with(&db, ORG, &second).await.unwrap();
            assert_eq!(
                (page.rows[0].latest.id.as_str(), page.total),
                ("x2", 2),
                "{name}"
            );
            let counts: Vec<u64> = page.severity_counts.values().copied().collect();
            assert_eq!(counts, [0, 2, 0, 0], "{name}: groups, not incidents");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_group_counts_only_what_opened_inside_the_window() {
        for (name, db, schema) in kind_backends().await {
            for (id, at) in [("i1", 9), ("i2", 10), ("i3", 20)] {
                grouped(&db, id, "x", at, None).await;
            }
            for (from, expected) in [
                (9, vec![("i3", 3)]),
                (10, vec![("i3", 2)]),
                (11, vec![]),
                (21, vec![]),
            ] {
                assert_eq!(
                    found(&db, &since(from)).await,
                    pairs(&expected),
                    "{name}: {from}"
                );
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn filters_apply_to_the_latest_incident_of_a_group() {
        use config::meta::alerts::incidents::IncidentStatus;
        for (name, db, schema) in kind_backends().await {
            grouped(&db, "x1", "x", 1, None).await;
            grouped(&db, "x2", "x", 2, Some("noisy_threshold")).await;
            grouped(&db, "y1", "y", 1, Some("noisy_threshold")).await;
            let mut open: alert_incidents::ActiveModel =
                grouped(&db, "y2", "y", 2, None).await.into();
            open.group_values = Set(json!({"service": "api"}));
            open.update(&db).await.unwrap();
            let open = IncidentFilter {
                statuses: vec![IncidentStatus::Open],
                ..Default::default()
            };
            let labelled = IncidentFilter {
                labels: [("service".to_string(), vec!["api".to_string()])].into(),
                ..Default::default()
            };
            for filter in [open, labelled] {
                let query = RecurringQuery { filter, ..since(0) };
                assert_eq!(
                    found(&db, &query).await,
                    pairs(&[("y2", 2)]),
                    "{name}: {query:?}"
                );
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn the_last_cause_is_the_newest_recorded_one_even_before_the_window() {
        for (name, db, schema) in kind_backends().await {
            grouped(&db, "i1", "x", 1, Some("genuine_defect")).await;
            grouped(&db, "i2", "x", 3, Some("noisy_threshold")).await;
            grouped(&db, "i3", "x", 10, Some("not_a_cause")).await;
            let latest = grouped(&db, "i4", "x", 11, None).await;
            let page = recurring_with(&db, ORG, &since(10)).await.unwrap();
            let expected = RecordedCause {
                incident_id: "i2".to_string(),
                cause: ResolutionCause::NoisyThreshold,
                note: Some("note of i2".to_string()),
                by: Some("ana@example.com".to_string()),
                at: 4,
            };
            assert_eq!(page.rows[0].last_cause, Some(expected.clone()), "{name}");
            let seen = seen_before_with(&db, ORG, &[latest], 10).await.unwrap();
            assert_eq!(
                seen["i4"],
                IncidentRepeat {
                    count: 2,
                    position: 2,
                    since: 10,
                    last_cause: Some(expected),
                },
                "{name}"
            );
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_incident_knows_its_place_among_its_group_and_never_its_own_cause() {
        for (name, db, schema) in kind_backends().await {
            let mut incidents = Vec::new();
            for (id, key, at, cause) in [
                ("old", "x", 1, None),
                ("b", "x", 5, Some("genuine_defect")),
                ("c", "x", 5, Some("noisy_threshold")),
                ("d", "x", 9, None),
                ("lone", "y", 9, Some("still_unknown")),
            ] {
                incidents.push(grouped(&db, id, key, at, cause).await);
            }
            let mut case = incidents[4].clone();
            case.id = "case".to_string();
            case.repeat_key = None;
            incidents.push(case);
            let seen = seen_before_with(&db, ORG, &incidents, 5).await.unwrap();
            let place = |id: &str| {
                let repeat = &seen[id];
                let cause = repeat.last_cause.as_ref().map(|c| c.incident_id.as_str());
                (repeat.position, repeat.count, cause)
            };
            assert_eq!(place("b"), (1, 3, Some("c")), "{name}");
            assert_eq!(place("c"), (2, 3, Some("b")), "{name}");
            assert_eq!(place("d"), (3, 3, Some("c")), "{name}");
            assert_eq!(place("lone"), (1, 1, None), "{name}");
            assert_eq!(seen.len(), 4, "{name}: no old incident and no case");
            assert!(seen_before_with(&db, ORG, &[], 5).await.unwrap().is_empty());
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_incident_that_became_a_security_case_leaves_its_group() {
        for (name, db, schema) in kind_backends().await {
            for (id, at) in [("i1", 1), ("i2", 2)] {
                grouped(&db, id, "x", at, None).await;
            }
            let case = grouped(&db, "case", "x", 3, Some("genuine_defect")).await;
            let mut case: alert_incidents::ActiveModel = case.into();
            case.security_case = Set(true);
            let case = case.update(&db).await.unwrap();
            let latest = grouped(&db, "i4", "x", 4, None).await;

            let page = recurring_with(&db, ORG, &since(0)).await.unwrap();
            assert_eq!((page.rows.len(), page.rows[0].count), (1, 3), "{name}");
            assert_eq!(page.rows[0].last_cause, None, "{name}");
            let seen = seen_before_with(&db, ORG, &[case, latest], 0).await;
            let seen = seen.unwrap();
            assert_eq!(seen.len(), 1, "{name}: not the case");
            let repeat = &seen["i4"];
            assert_eq!((repeat.position, repeat.count), (3, 3), "{name}");
            assert_eq!(repeat.last_cause, None, "{name}");
            drop_kind_schema(schema).await;
        }
    }

    /// Each incident needs its own `at`: one firing of an alert opens one incident.
    async fn open(
        db: &DatabaseConnection,
        id: &str,
        alert: &FirstAlert<'_>,
        at: i64,
        values: &str,
    ) {
        let values = serde_json::from_str(values).unwrap();
        let opening = create_with_first_alert_with(
            db,
            Some(id),
            ORG,
            "P2",
            values,
            "service",
            at,
            None,
            None,
            alert,
        )
        .await
        .unwrap();
        assert!(matches!(opening, Opening::Opened(_)), "{id}: {opening:?}");
    }

    async fn stored(db: &DatabaseConnection, id: &str) -> alert_incidents::Model {
        let row = alert_incidents::Entity::find_by_id(id).one(db).await;
        row.unwrap().unwrap()
    }

    #[tokio::test]
    async fn a_new_incident_is_keyed_by_its_opener_and_target_and_keeps_the_key() {
        for (name, db, schema) in kind_backends().await {
            let other_alert = FirstAlert {
                alert_id: "a2",
                ..ALERT
            };
            open(&db, "i1", &ALERT, 100, r#"{"service":"api"}"#).await;
            open(&db, "i2", &ALERT, 101, r#"{"service":"web"}"#).await;
            open(&db, "i3", &other_alert, 102, r#"{"service":"api"}"#).await;
            open(&db, "i4", &ALERT, 103, "{}").await;
            let first = stored(&db, "i1").await;
            assert_eq!(first.opening_alert_id.as_deref(), Some("a1"), "{name}");
            let key = first.repeat_key.clone().unwrap();
            for id in ["i2", "i3", "i4"] {
                assert_ne!(
                    stored(&db, id).await.repeat_key,
                    Some(key.clone()),
                    "{name}: {id}"
                );
            }
            let by_labels = repeat_target(&json!({}), ALERT.labels);
            assert_eq!(
                stored(&db, "i4").await.repeat_key,
                Some(repeat_key("a1", &by_labels)),
                "{name}"
            );

            let mut upgraded: alert_incidents::ActiveModel = first.into();
            upgraded.group_values = Set(json!({"service": "api", "cluster": "prod"}));
            upgraded.update(&db).await.unwrap();
            link_firing(&db, "i1", &other_alert, 200, None)
                .await
                .unwrap();
            let after = stored(&db, "i1").await;
            assert_eq!(after.repeat_key, Some(key), "{name}");
            assert_eq!(after.opening_alert_id.as_deref(), Some("a1"), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_incident_created_empty_is_keyed_by_the_first_firing_linked_and_a_case_never() {
        for (name, db, schema) in kind_backends().await {
            for (id, historical) in [("replica", None), ("case", Some(false))] {
                let values = json!({"service": "api"});
                let span = (1, 1);
                let mut row =
                    new_incident(ORG, "P2", values, "service", span, None, None, historical);
                row.id = Set(id.to_string());
                row.insert(&db).await.unwrap();
                link_firing(&db, id, &ALERT, 100, None).await.unwrap();
            }
            open(&db, "origin", &ALERT, 101, r#"{"service":"api"}"#).await;
            let origin = stored(&db, "origin").await;
            let replica = stored(&db, "replica").await;
            assert!(origin.repeat_key.is_some(), "{name}");
            assert_eq!(replica.repeat_key, origin.repeat_key, "{name}");
            assert_eq!(stored(&db, "case").await.repeat_key, None, "{name}");
            drop_kind_schema(schema).await;
        }
    }
}
