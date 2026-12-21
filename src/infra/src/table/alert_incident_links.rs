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

//! The links between incidents, and the incident reads the linker and the map overlay need.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, FromQueryResult, PaginatorTrait,
    QueryFilter, QueryOrder, QuerySelect, Set, sea_query::OnConflict,
};

use super::entity::{alert_incident_links, alert_incidents};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

pub const WITHDRAWN: &str = "withdrawn";
const UNRESOLVED: [&str; 2] = ["open", "acknowledged"];
/// Two lists of this many bound ids stay far under SQLite's 32,766 per statement.
const IDS_CHUNK: usize = 1_000;

/// An ops incident as the linker and the overlay need it; no alerts, no topology.
#[derive(Clone, Debug, PartialEq, FromQueryResult)]
pub struct IncidentSummary {
    pub id: String,
    pub status: String,
    pub severity: String,
    pub title: Option<String>,
    pub group_values: serde_json::Value,
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    pub resolved_at: Option<i64>,
}

/// The unordered pair key: the lesser id first.
pub fn pair_key(x: &str, y: &str) -> (String, String) {
    super::incident_membership::pair_key(x, y)
}

/// Every link of the incident, withdrawn ones included.
pub async fn of_incident(
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    of_incident_with(get_orm_client_ro().await, org_id, incident_id).await
}

/// Every link of any of `ids`, withdrawn ones included.
pub async fn of_incidents(
    org_id: &str,
    ids: &[String],
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    of_incidents_with(get_orm_client_rw().await, org_id, ids).await
}

/// The live links with both ends in `ids`.
pub async fn among(
    org_id: &str,
    ids: &[String],
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    among_with(get_orm_client_ro().await, org_id, ids).await
}

pub async fn of_incidents_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    let mut links = Vec::new();
    for chunk in ids.chunks(IDS_CHUNK) {
        links.extend(
            alert_incident_links::Entity::find()
                .filter(alert_incident_links::Column::OrgId.eq(org_id))
                .filter(
                    Condition::any()
                        .add(alert_incident_links::Column::IncidentA.is_in(chunk))
                        .add(alert_incident_links::Column::IncidentB.is_in(chunk)),
                )
                .all(conn)
                .await?,
        );
    }
    links.sort_by(|x, y| (&x.incident_a, &x.incident_b).cmp(&(&y.incident_a, &y.incident_b)));
    links.dedup_by(|x, y| (&x.incident_a, &x.incident_b) == (&y.incident_a, &y.incident_b));
    Ok(links)
}

pub async fn among_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    let mut links = Vec::new();
    for chunk in ids.chunks(IDS_CHUNK / 2) {
        links.extend(
            alert_incident_links::Entity::find()
                .filter(alert_incident_links::Column::OrgId.eq(org_id))
                .filter(alert_incident_links::Column::Direction.ne(WITHDRAWN))
                .filter(alert_incident_links::Column::IncidentA.is_in(chunk))
                .filter(alert_incident_links::Column::IncidentB.is_in(ids))
                .all(conn)
                .await?,
        );
    }
    Ok(links)
}

/// Applies a link another region wrote, only if it is newer than the stored row; whether it
/// changed anything.
pub async fn apply_newer(row: alert_incident_links::Model) -> Result<bool, errors::Error> {
    apply_newer_with(get_orm_client_rw().await, row).await
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    alert_incident_links::Entity::delete_many()
        .filter(alert_incident_links::Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

/// The ops incidents not resolved, whatever their onset.
pub async fn unresolved_ops(org_id: &str) -> Result<Vec<IncidentSummary>, errors::Error> {
    unresolved_ops_with(get_orm_client_ro().await, org_id).await
}

/// The newest `limit` ops incidents whose onset is at or after `since`, resolved or not.
pub async fn opened_since(
    org_id: &str,
    since: i64,
    limit: u64,
) -> Result<Vec<IncidentSummary>, errors::Error> {
    opened_since_with(get_orm_client_ro().await, org_id, since, limit).await
}

/// The ops incidents opened at or after `since.0` and resolved at or after `since.1`, uncapped:
/// the candidate rules cap them after eligibility.
pub async fn resolved_since(
    org_id: &str,
    since: (i64, i64),
) -> Result<Vec<IncidentSummary>, errors::Error> {
    resolved_since_with(get_orm_client_ro().await, org_id, since).await
}

/// The ops incidents among `ids`, whatever their state.
pub async fn ops_by_ids(
    org_id: &str,
    ids: &[String],
) -> Result<Vec<IncidentSummary>, errors::Error> {
    ops_by_ids_with(get_orm_client_ro().await, org_id, ids).await
}

/// The newest `limit` ops incidents active at some point in `[start, end]`, with how many
/// were active in all.
pub async fn active_between(
    org_id: &str,
    window: (i64, i64),
    limit: u64,
) -> Result<(Vec<IncidentSummary>, u64), errors::Error> {
    active_between_with(get_orm_client_ro().await, org_id, window, limit).await
}

/// The next `limit` ops incidents active at some point in `[start, end]`, in the order of
/// [active_between] and after the `(onset, id)` of the last one read.
pub async fn active_page(
    org_id: &str,
    window: (i64, i64),
    after: Option<(i64, &str)>,
    limit: u64,
) -> Result<Vec<IncidentSummary>, errors::Error> {
    active_page_with(get_orm_client_ro().await, org_id, window, after, limit).await
}

pub async fn unresolved_ops_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<IncidentSummary>, errors::Error> {
    Ok(summaries(org_id)
        .filter(alert_incidents::Column::Status.is_in(UNRESOLVED))
        .into_model::<IncidentSummary>()
        .all(conn)
        .await?)
}

pub async fn opened_since_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    since: i64,
    limit: u64,
) -> Result<Vec<IncidentSummary>, errors::Error> {
    Ok(summaries(org_id)
        .filter(alert_incidents::Column::FirstAlertAt.gte(since))
        .order_by_desc(alert_incidents::Column::FirstAlertAt)
        .order_by_asc(alert_incidents::Column::Id)
        .limit(limit)
        .into_model::<IncidentSummary>()
        .all(conn)
        .await?)
}

pub async fn resolved_since_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    (opened_since, resolved_since): (i64, i64),
) -> Result<Vec<IncidentSummary>, errors::Error> {
    Ok(summaries(org_id)
        .filter(alert_incidents::Column::FirstAlertAt.gte(opened_since))
        .filter(alert_incidents::Column::ResolvedAt.gte(resolved_since))
        .into_model::<IncidentSummary>()
        .all(conn)
        .await?)
}

pub async fn ops_by_ids_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
) -> Result<Vec<IncidentSummary>, errors::Error> {
    let mut found = Vec::new();
    for chunk in ids.chunks(IDS_CHUNK) {
        found.extend(
            summaries(org_id)
                .filter(alert_incidents::Column::Id.is_in(chunk))
                .into_model::<IncidentSummary>()
                .all(conn)
                .await?,
        );
    }
    Ok(found)
}

pub async fn active_between_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    (start, end): (i64, i64),
    limit: u64,
) -> Result<(Vec<IncidentSummary>, u64), errors::Error> {
    let total = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(false))
        .filter(alert_incidents::Column::FirstAlertAt.lte(end))
        .filter(active_since(start))
        .count(conn)
        .await?;
    let newest = active_page_with(conn, org_id, (start, end), None, limit).await?;
    Ok((newest, total))
}

pub async fn active_page_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    (start, end): (i64, i64),
    after: Option<(i64, &str)>,
    limit: u64,
) -> Result<Vec<IncidentSummary>, errors::Error> {
    use alert_incidents::Column as C;
    let mut page = summaries(org_id)
        .filter(C::FirstAlertAt.lte(end))
        .filter(active_since(start));
    if let Some((onset, id)) = after {
        page = page.filter(
            Condition::any().add(C::FirstAlertAt.lt(onset)).add(
                Condition::all()
                    .add(C::FirstAlertAt.eq(onset))
                    .add(C::Id.gt(id)),
            ),
        );
    }
    Ok(page
        .order_by_desc(C::FirstAlertAt)
        .order_by_asc(C::Id)
        .limit(limit)
        .into_model::<IncidentSummary>()
        .all(conn)
        .await?)
}

/// Still unresolved, or resolved no earlier than `start`.
fn active_since(start: i64) -> Condition {
    Condition::any()
        .add(alert_incidents::Column::Status.is_in(UNRESOLVED))
        .add(alert_incidents::Column::ResolvedAt.gte(start))
}

pub async fn of_incident_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<alert_incident_links::Model>, errors::Error> {
    Ok(alert_incident_links::Entity::find()
        .filter(alert_incident_links::Column::OrgId.eq(org_id))
        .filter(
            Condition::any()
                .add(alert_incident_links::Column::IncidentA.eq(incident_id))
                .add(alert_incident_links::Column::IncidentB.eq(incident_id)),
        )
        .all(conn)
        .await?)
}

/// The update goes first and, once more after the insert, in case a concurrent insert of an
/// older row won the insert.
pub async fn apply_newer_with<C: ConnectionTrait>(
    conn: &C,
    row: alert_incident_links::Model,
) -> Result<bool, errors::Error> {
    use alert_incident_links::Column as C;
    let newer = || async {
        let updated = alert_incident_links::Entity::update_many()
            .col_expr(C::Direction, row.direction.clone().into())
            .col_expr(C::Path, row.path.clone().into())
            .col_expr(C::UpdatedAt, row.updated_at.into())
            .filter(C::OrgId.eq(&row.org_id))
            .filter(C::IncidentA.eq(&row.incident_a))
            .filter(C::IncidentB.eq(&row.incident_b))
            .filter(C::UpdatedAt.lt(row.updated_at))
            .exec(conn)
            .await?;
        Ok::<_, errors::Error>(updated.rows_affected > 0)
    };
    if newer().await? {
        return Ok(true);
    }
    let inserted = alert_incident_links::Entity::insert(active(row.clone()))
        .on_conflict(
            OnConflict::columns([C::OrgId, C::IncidentA, C::IncidentB])
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(conn)
        .await?;
    Ok(inserted > 0 || newer().await?)
}

pub async fn delete_for_incident_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    incident_id: &str,
) -> Result<u64, errors::Error> {
    Ok(alert_incident_links::Entity::delete_many()
        .filter(alert_incident_links::Column::OrgId.eq(org_id))
        .filter(
            Condition::any()
                .add(alert_incident_links::Column::IncidentA.eq(incident_id))
                .add(alert_incident_links::Column::IncidentB.eq(incident_id)),
        )
        .exec(conn)
        .await?
        .rows_affected)
}

fn summaries(org_id: &str) -> sea_orm::Select<alert_incidents::Entity> {
    use alert_incidents::Column as C;
    alert_incidents::Entity::find()
        .select_only()
        .columns([
            C::Id,
            C::Status,
            C::Severity,
            C::Title,
            C::GroupValues,
            C::FirstAlertAt,
            C::LastAlertAt,
            C::ResolvedAt,
        ])
        .filter(C::OrgId.eq(org_id))
        .filter(C::SecurityCase.eq(false))
}

fn active(row: alert_incident_links::Model) -> alert_incident_links::ActiveModel {
    alert_incident_links::ActiveModel {
        org_id: Set(row.org_id),
        incident_a: Set(row.incident_a),
        incident_b: Set(row.incident_b),
        direction: Set(row.direction),
        path: Set(row.path),
        created_at: Set(row.created_at),
        updated_at: Set(row.updated_at),
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{ActiveModelTrait, Database, DatabaseConnection, Schema};

    use super::*;

    async fn links_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(alert_incident_links::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        db
    }

    fn link(a: &str, b: &str, direction: &str, updated_at: i64) -> alert_incident_links::Model {
        alert_incident_links::Model {
            org_id: "acme".to_string(),
            incident_a: a.to_string(),
            incident_b: b.to_string(),
            direction: direction.to_string(),
            path: "[]".to_string(),
            created_at: 1,
            updated_at,
        }
    }

    async fn stored(db: &DatabaseConnection) -> Vec<alert_incident_links::Model> {
        alert_incident_links::Entity::find()
            .order_by_asc(alert_incident_links::Column::IncidentA)
            .all(db)
            .await
            .unwrap()
    }

    #[test]
    fn a_pair_has_one_key_whichever_way_it_is_asked() {
        assert_eq!(pair_key("b", "a"), ("a".to_string(), "b".to_string()));
        assert_eq!(pair_key("a", "b"), pair_key("b", "a"));
    }

    #[tokio::test]
    async fn a_replicated_link_applies_only_when_newer_than_the_stored_row() {
        let db = links_db().await;
        assert!(
            apply_newer_with(&db, link("a", "b", "none", 10))
                .await
                .unwrap()
        );
        // redelivery of the same message changes nothing
        assert!(
            !apply_newer_with(&db, link("a", "b", "none", 10))
                .await
                .unwrap()
        );
        assert!(
            apply_newer_with(&db, link("a", "b", "a_to_b", 30))
                .await
                .unwrap()
        );
        // an older message arriving late is dropped
        assert!(
            !apply_newer_with(&db, link("a", "b", "b_to_a", 20))
                .await
                .unwrap()
        );
        let rows = stored(&db).await;
        assert_eq!(rows.len(), 1);
        assert_eq!(
            (rows[0].direction.as_str(), rows[0].updated_at),
            ("a_to_b", 30)
        );
    }

    #[tokio::test]
    async fn an_older_local_write_leaves_a_newer_replicated_row_alone() {
        let db = links_db().await;
        apply_newer_with(&db, link("a", "b", "b_to_a", 50))
            .await
            .unwrap();
        assert!(
            !apply_newer_with(&db, link("a", "b", "none", 40))
                .await
                .unwrap()
        );
        let rows = stored(&db).await;
        assert_eq!(
            (rows[0].direction.as_str(), rows[0].updated_at),
            ("b_to_a", 50)
        );
    }

    #[tokio::test]
    async fn a_replicated_link_needs_neither_incident_to_exist() {
        let db = links_db().await;
        assert!(
            apply_newer_with(&db, link("x", "y", WITHDRAWN, 5))
                .await
                .unwrap()
        );
        assert_eq!(stored(&db).await[0].direction, WITHDRAWN);
    }

    #[tokio::test]
    async fn deleting_an_incident_removes_its_links_on_both_sides() {
        let db = links_db().await;
        for (a, b) in [("a", "b"), ("b", "c"), ("c", "d")] {
            apply_newer_with(&db, link(a, b, "none", 1)).await.unwrap();
        }
        let mut other_org = link("b", "z", "none", 1);
        other_org.org_id = "other".to_string();
        apply_newer_with(&db, other_org).await.unwrap();
        assert_eq!(delete_for_incident_with(&db, "acme", "b").await.unwrap(), 2);
        let left: Vec<_> = stored(&db)
            .await
            .into_iter()
            .map(|r| (r.org_id, r.incident_a))
            .collect();
        assert_eq!(
            left,
            [
                ("other".to_string(), "b".to_string()),
                ("acme".to_string(), "c".to_string())
            ]
        );
    }

    async fn incidents_db() -> DatabaseConnection {
        let db = links_db().await;
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(alert_incidents::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        db
    }

    struct Seed<'a> {
        id: &'a str,
        org: &'a str,
        status: &'a str,
        first: i64,
        resolved_at: Option<i64>,
        case: bool,
    }

    async fn seed(db: &DatabaseConnection, s: Seed<'_>) {
        alert_incidents::ActiveModel {
            id: Set(s.id.to_string()),
            org_id: Set(s.org.to_string()),
            status: Set(s.status.to_string()),
            severity: Set("P2".to_string()),
            group_values: Set(serde_json::json!({"service": s.id})),
            key_type: Set("Primary".to_string()),
            first_alert_at: Set(s.first),
            last_alert_at: Set(s.first + 1),
            resolved_at: Set(s.resolved_at),
            alert_count: Set(1),
            created_at: Set(s.first),
            updated_at: Set(s.first),
            security_case: Set(s.case),
            ..Default::default()
        }
        .insert(db)
        .await
        .unwrap();
    }

    fn open(id: &str, first: i64) -> Seed<'_> {
        Seed {
            id,
            org: "acme",
            status: "open",
            first,
            resolved_at: None,
            case: false,
        }
    }

    fn ids(found: Vec<IncidentSummary>) -> Vec<String> {
        found.into_iter().map(|i| i.id).collect()
    }

    #[tokio::test]
    async fn the_cohort_reads_ops_incidents_of_the_org_newest_first_with_their_service() {
        let db = incidents_db().await;
        seed(&db, open("old", 10)).await;
        seed(&db, open("mid", 20)).await;
        seed(
            &db,
            Seed {
                status: "resolved",
                resolved_at: Some(35),
                ..open("new", 30)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                case: true,
                ..open("case", 40)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                org: "other",
                ..open("elsewhere", 50)
            },
        )
        .await;
        let found = opened_since_with(&db, "acme", 15, 10).await.unwrap();
        assert_eq!(ids(found.clone()), ["new", "mid"]);
        assert_eq!(found[1].group_values["service"], "mid");
        // the limit keeps the newest
        let capped = opened_since_with(&db, "acme", 0, 1).await.unwrap();
        assert_eq!(ids(capped), ["new"]);
        let unresolved = unresolved_ops_with(&db, "acme").await.unwrap();
        let mut got = ids(unresolved);
        got.sort();
        assert_eq!(got, ["mid", "old"]);
    }

    #[tokio::test]
    async fn a_capped_read_breaks_onset_ties_by_id() {
        let db = incidents_db().await;
        for id in ["c", "a", "d", "b"] {
            seed(&db, open(id, 10)).await;
        }
        let capped = opened_since_with(&db, "acme", 0, 2).await.unwrap();
        assert_eq!(ids(capped), ["a", "b"]);
        let (newest, total) = active_between_with(&db, "acme", (0, 20), 3).await.unwrap();
        assert_eq!(ids(newest), ["a", "b", "c"]);
        assert_eq!(total, 4);
    }

    #[tokio::test]
    async fn pages_of_active_incidents_follow_the_capped_order_across_onset_ties() {
        let db = incidents_db().await;
        for (id, onset) in [("c", 10), ("a", 10), ("d", 30), ("b", 10), ("e", 20)] {
            seed(&db, open(id, onset)).await;
        }
        let (all, _) = active_between_with(&db, "acme", (0, 40), 10).await.unwrap();
        let mut paged = vec![];
        let mut after: Option<(i64, String)> = None;
        loop {
            let cursor = after.as_ref().map(|(t, id)| (*t, id.as_str()));
            let page = active_page_with(&db, "acme", (0, 40), cursor, 2)
                .await
                .unwrap();
            after = page.last().map(|r| (r.first_alert_at, r.id.clone()));
            let last = page.len() < 2;
            paged.extend(page);
            if last {
                break;
            }
        }
        assert_eq!(ids(paged), ids(all));
    }

    #[tokio::test]
    async fn resolved_candidates_are_read_whole_whatever_newer_incidents_exist() {
        let db = incidents_db().await;
        let resolved = |at: i64| Seed {
            status: "resolved",
            resolved_at: Some(at),
            ..open("placeholder", 40)
        };
        seed(
            &db,
            Seed {
                id: "recent",
                ..resolved(95)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                id: "stale",
                ..resolved(50)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                id: "before",
                first: 20,
                ..resolved(95)
            },
        )
        .await;
        for i in 0..30 {
            let id = format!("noise{i}");
            seed(&db, open(&id, 200 + i)).await;
        }
        let found = resolved_since_with(&db, "acme", (30, 90)).await.unwrap();
        assert_eq!(ids(found), ["recent"]);
    }

    #[tokio::test]
    async fn incidents_are_found_by_id_in_their_org_only() {
        let db = incidents_db().await;
        seed(&db, open("a", 10)).await;
        seed(
            &db,
            Seed {
                case: true,
                ..open("case", 20)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                org: "other",
                ..open("b", 30)
            },
        )
        .await;
        let wanted = ["a", "case", "b", "gone"].map(String::from);
        assert_eq!(
            ids(ops_by_ids_with(&db, "acme", &wanted).await.unwrap()),
            ["a"]
        );
    }

    #[tokio::test]
    async fn a_subject_is_an_ops_incident_of_the_requests_org_only() {
        let db = incidents_db().await;
        seed(&db, open("mine", 10)).await;
        seed(
            &db,
            Seed {
                case: true,
                ..open("case", 20)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                org: "other",
                ..open("theirs", 30)
            },
        )
        .await;
        let found =
            async |org: &str, id: &str| ops_by_ids_with(&db, org, &[id.to_string()]).await.unwrap();
        assert_eq!(ids(found("acme", "mine").await), ["mine"]);
        assert!(found("acme", "case").await.is_empty());
        assert!(found("acme", "theirs").await.is_empty());
        assert_eq!(ids(found("other", "theirs").await), ["theirs"]);
    }

    #[tokio::test]
    async fn the_overlay_lists_incidents_active_in_the_window_the_list_would_show() {
        let db = incidents_db().await;
        // window [100, 200]
        seed(&db, open("open_before", 50)).await;
        seed(&db, open("open_inside", 150)).await;
        seed(&db, open("opens_after", 250)).await;
        seed(
            &db,
            Seed {
                status: "resolved",
                resolved_at: Some(120),
                ..open("resolved_inside", 60)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                status: "resolved",
                resolved_at: Some(90),
                ..open("resolved_before", 60)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                status: "acknowledged",
                ..open("acked", 70)
            },
        )
        .await;
        seed(
            &db,
            Seed {
                case: true,
                ..open("case", 150)
            },
        )
        .await;
        let (newest, total) = active_between_with(&db, "acme", (100, 200), 3)
            .await
            .unwrap();
        assert_eq!(total, 4);
        assert_eq!(ids(newest), ["open_inside", "acked", "resolved_inside"]);
        let (all, _) = active_between_with(&db, "acme", (100, 200), 10)
            .await
            .unwrap();
        assert_eq!(
            ids(all),
            ["open_inside", "acked", "resolved_inside", "open_before"]
        );
    }

    #[tokio::test]
    async fn links_among_incidents_are_the_live_ones_with_both_ends_listed() {
        let db = links_db().await;
        apply_newer_with(&db, link("a", "b", "a_to_b", 1))
            .await
            .unwrap();
        apply_newer_with(&db, link("a", "c", "none", 1))
            .await
            .unwrap();
        apply_newer_with(&db, link("b", "c", WITHDRAWN, 1))
            .await
            .unwrap();
        apply_newer_with(&db, link("c", "d", "none", 1))
            .await
            .unwrap();
        let ids = ["a", "b", "c"].map(String::from);
        let mut got: Vec<_> = among_with(&db, "acme", &ids)
            .await
            .unwrap()
            .into_iter()
            .map(|l| (l.incident_a, l.incident_b))
            .collect();
        got.sort();
        assert_eq!(
            got,
            [
                ("a".to_string(), "b".to_string()),
                ("a".to_string(), "c".to_string())
            ]
        );
        let all = of_incidents_with(&db, "acme", &["c".to_string()])
            .await
            .unwrap();
        assert_eq!(all.len(), 3, "withdrawn ones are read for the job");
    }

    #[tokio::test]
    async fn an_incidents_links_are_found_from_either_end() {
        let db = links_db().await;
        apply_newer_with(&db, link("a", "b", "none", 1))
            .await
            .unwrap();
        apply_newer_with(&db, link("b", "c", WITHDRAWN, 1))
            .await
            .unwrap();
        apply_newer_with(&db, link("c", "d", "none", 1))
            .await
            .unwrap();
        let found = of_incident_with(&db, "acme", "b").await.unwrap();
        assert_eq!(found.len(), 2);
    }
}
