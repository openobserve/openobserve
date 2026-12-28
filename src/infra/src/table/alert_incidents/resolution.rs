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

//! Who closed an incident and why, kept on its row until it reopens.

use config::meta::alerts::incidents::{Resolution, SYSTEM_USER_EMAIL};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, Set, sea_query::Expr,
};

use crate::{db::get_orm_client_rw, errors, table::entity::alert_incidents};

/// Records the close at `resolved_at`; false when the incident reopened, closed again or already
/// has a closer. A given cause or note replaces an automatic close, which has neither.
pub async fn record_resolution(
    org_id: &str,
    id: &str,
    resolved_at: i64,
    resolution: &Resolution,
) -> Result<bool, errors::Error> {
    let conn = get_orm_client_rw().await;
    record_resolution_with(conn, org_id, id, resolved_at, resolution).await
}

/// [`record_resolution`] on a given connection.
pub async fn record_resolution_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    resolved_at: i64,
    resolution: &Resolution,
) -> Result<bool, errors::Error> {
    use alert_incidents::Column;
    let cause = resolution.cause.map(|cause| cause.as_str().to_string());
    let recorded = alert_incidents::Entity::update_many()
        .col_expr(Column::ResolvedBy, Expr::value(resolution.by.clone()))
        .col_expr(Column::ResolveCause, Expr::value(cause))
        .col_expr(Column::ResolveNote, Expr::value(resolution.note.clone()))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(config::utils::time::now_micros()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .filter(Column::Status.eq("resolved"))
        .filter(Column::ResolvedAt.eq(resolved_at))
        .filter(
            Condition::any()
                .add(Column::ResolvedBy.is_null())
                .add_option(resolution.is_explained().then(unexplained_automatic)),
        )
        .exec(conn)
        .await?;
    Ok(recorded.rows_affected > 0)
}

fn unexplained_automatic() -> Condition {
    use alert_incidents::Column;
    Condition::all()
        .add(Column::ResolvedBy.eq(SYSTEM_USER_EMAIL))
        .add(Column::ResolveCause.is_null())
        .add(Column::ResolveNote.is_null())
}

/// Puts the closer and cause on the row being resolved, so no failure can come between them.
pub(super) fn set_resolution(row: &mut alert_incidents::ActiveModel, by: &Resolution) {
    row.resolved_by = Set(Some(by.by.clone()));
    row.resolve_cause = Set(by.cause.map(|cause| cause.as_str().to_string()));
    row.resolve_note = Set(by.note.clone());
}

/// Forgets the last close, as a reopened incident has none.
pub(super) fn clear_resolution(row: &mut alert_incidents::ActiveModel) {
    row.resolved_by = Set(None);
    row.resolve_cause = Set(None);
    row.resolve_note = Set(None);
}

#[cfg(test)]
mod tests {
    use config::meta::oncall::ResolutionCause;
    use sea_orm::{ActiveModelTrait, DatabaseConnection};

    use super::{
        super::{
            new_incident,
            tests::{drop_kind_schema, kind_backends},
            update_status_with, write_status,
        },
        *,
    };

    async fn resolved(db: &DatabaseConnection) -> alert_incidents::Model {
        let span = (1, 1);
        let values = serde_json::json!({});
        let row = new_incident("acme", "P2", values, "k", span, None, None, None);
        let id = row.insert(db).await.unwrap().id;
        update_status_with(db, "acme", &id, "resolved")
            .await
            .unwrap()
    }

    fn by(user: &str) -> Resolution {
        Resolution {
            by: user.to_string(),
            cause: Some(ResolutionCause::NoisyThreshold),
            note: Some("Raised it".to_string()),
        }
    }

    async fn stored(
        db: &DatabaseConnection,
        id: &str,
    ) -> (Option<String>, Option<String>, Option<String>) {
        let row = alert_incidents::Entity::find_by_id(id).one(db).await;
        let row = row.unwrap().unwrap();
        (row.resolved_by, row.resolve_cause, row.resolve_note)
    }

    #[tokio::test]
    async fn a_resolve_stores_its_closer_in_the_same_write_and_other_changes_store_none() {
        for (name, db, schema) in kind_backends().await {
            let row = new_incident(
                "acme",
                "P2",
                serde_json::json!({}),
                "k",
                (1, 1),
                None,
                None,
                None,
            );
            let id = row.insert(&db).await.unwrap().id;
            let set = |status: &'static str| {
                let (db, id) = (&db, id.as_str());
                async move { write_status(db, "acme", id, status, Some(&by("ana"))).await }
            };
            set("acknowledged").await.unwrap();
            assert_eq!(stored(&db, &id).await, (None, None, None), "{name}");
            let closed = set("resolved").await.unwrap();
            assert_eq!(closed.resolved_by.as_deref(), Some("ana"), "{name}");
            let expected = ["ana", "noisy_threshold", "Raised it"].map(|s| Some(s.to_string()));
            assert_eq!(stored(&db, &id).await, expected.into(), "{name}");
            set("open").await.unwrap();
            assert_eq!(stored(&db, &id).await, (None, None, None), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_persons_cause_replaces_an_automatic_close_that_has_none() {
        for (name, db, schema) in kind_backends().await {
            let incident = resolved(&db).await;
            let (id, at) = (incident.id.as_str(), incident.resolved_at.unwrap());
            let bare = |user: &str| Resolution {
                by: user.to_string(),
                cause: None,
                note: None,
            };
            for (resolution, recorded) in [
                (bare(SYSTEM_USER_EMAIL), true),
                (bare("ana"), false),
                (by("ana"), true),
                (by("bo"), false),
            ] {
                let done = record_resolution_with(&db, "acme", id, at, &resolution).await;
                assert_eq!(done.unwrap(), recorded, "{name}: {resolution:?}");
            }
            let expected = ["ana", "noisy_threshold", "Raised it"].map(|s| Some(s.to_string()));
            assert_eq!(stored(&db, id).await, expected.into(), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn the_first_closer_of_this_close_is_recorded_and_a_reopen_forgets_it() {
        for (name, db, schema) in kind_backends().await {
            let incident = resolved(&db).await;
            let (id, at) = (incident.id.as_str(), incident.resolved_at.unwrap());
            for (org, closed_at) in [("other", at), ("acme", at - 1)] {
                let recorded = record_resolution_with(&db, org, id, closed_at, &by("ana")).await;
                assert!(!recorded.unwrap(), "{name}: {org} {closed_at}");
            }
            assert_eq!(stored(&db, id).await, (None, None, None), "{name}");
            for (user, recorded) in [("ana", true), ("bo", false)] {
                let done = record_resolution_with(&db, "acme", id, at, &by(user)).await;
                assert_eq!(done.unwrap(), recorded, "{name}: {user}");
            }
            let expected = ["ana", "noisy_threshold", "Raised it"].map(|s| Some(s.to_string()));
            assert_eq!(stored(&db, id).await, expected.into(), "{name}");

            let open = update_status_with(&db, "acme", id, "open").await.unwrap();
            assert_eq!(open.resolved_by, None, "{name}");
            assert_eq!(stored(&db, id).await, (None, None, None), "{name}");
            let late = record_resolution_with(&db, "acme", id, at, &by("ana")).await;
            assert!(!late.unwrap(), "{name}: reopened");
            drop_kind_schema(schema).await;
        }
    }
}
