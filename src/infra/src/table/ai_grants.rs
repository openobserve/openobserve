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

//! Service layer for `ai_grants`, standing approvals a member gave the assistant.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, DatabaseTransaction, EntityTrait,
    QueryFilter, QueryOrder, QuerySelect, Set,
    sea_query::{Expr, Func, LockType},
};

pub use super::entity::ai_grants::Model;
use super::{entity::ai_grants::*, fit};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

pub const SCOPE_ALWAYS: &str = "always";
pub const SCOPE_CHAT: &str = "chat";
/// A saved AutoResolve's standing approval; `operation` is `<saved id>:<step id>`.
pub const SCOPE_AUTORESOLVE: &str = "autoresolve";
/// The super-cluster org_user key carrying a saved AutoResolve's whole set of standing approvals.
pub const REPLICATED_STANDING_KEY: &str = "/org_users/ar_standing";

/// A grant to store; the id and time are filled in.
#[derive(Debug, Clone, Copy)]
pub struct NewGrant<'a> {
    pub org_id: &'a str,
    pub user_email: &'a str,
    pub tool: &'a str,
    pub operation: &'a str,
    pub scope: &'a str,
    pub chat_id: Option<&'a str>,
    pub granted_by: &'a str,
}

fn db_err(e: impl ToString) -> errors::Error {
    errors::DbError::SeaORMError(e.to_string()).into()
}

/// Stores `grant` unless the same one exists, which is then returned instead.
pub async fn insert(grant: &NewGrant<'_>, now: i64) -> Result<Model, errors::Error> {
    insert_with(get_orm_client_rw().await, grant, now).await
}

pub async fn insert_with<C: ConnectionTrait>(
    conn: &C,
    grant: &NewGrant<'_>,
    now: i64,
) -> Result<Model, errors::Error> {
    let mut same = Entity::find()
        .filter(Column::OrgId.eq(grant.org_id))
        .filter(Column::UserEmail.eq(grant.user_email))
        .filter(Column::Tool.eq(grant.tool))
        .filter(Column::Operation.eq(grant.operation))
        .filter(Column::Scope.eq(grant.scope));
    same = match grant.chat_id {
        Some(chat_id) => same.filter(Column::ChatId.eq(chat_id)),
        None => same.filter(Column::ChatId.is_null()),
    };
    if let Some(existing) = same.one(conn).await.map_err(db_err)? {
        return Ok(existing);
    }
    let model = Model {
        id: config::ider::ksuid(),
        org_id: fit(grant.org_id, 256),
        user_email: fit(grant.user_email, 256),
        tool: fit(grant.tool, 256),
        operation: fit(grant.operation, 128),
        scope: fit(grant.scope, 16),
        chat_id: grant.chat_id.map(|c| fit(c, 64)),
        granted_by: fit(grant.granted_by, 256),
        granted_at: now,
    };
    let record = ActiveModel {
        id: Set(model.id.clone()),
        org_id: Set(model.org_id.clone()),
        user_email: Set(model.user_email.clone()),
        tool: Set(model.tool.clone()),
        operation: Set(model.operation.clone()),
        scope: Set(model.scope.clone()),
        chat_id: Set(model.chat_id.clone()),
        granted_by: Set(model.granted_by.clone()),
        granted_at: Set(now),
    };
    Entity::insert(record).exec(conn).await.map_err(db_err)?;
    Ok(model)
}

pub async fn get(org_id: &str, id: &str) -> Result<Option<Model>, errors::Error> {
    get_with(get_orm_client_rw().await, org_id, id).await
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, errors::Error> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .one(conn)
        .await
        .map_err(db_err)
}

/// Reads the grant under a row lock, except on SQLite, which serializes writers.
pub async fn locked(
    txn: &DatabaseTransaction,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id));
    if txn.get_database_backend() != DatabaseBackend::Sqlite {
        query = query.lock(LockType::Update);
    }
    query.one(txn).await.map_err(db_err)
}

/// Every assistant grant of the org, or of one member when `user_email` is set; newest first.
pub async fn list(org_id: &str, user_email: Option<&str>) -> Result<Vec<Model>, errors::Error> {
    list_with(get_orm_client_ro().await, org_id, user_email).await
}

pub async fn list_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: Option<&str>,
) -> Result<Vec<Model>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Scope.is_in([SCOPE_ALWAYS, SCOPE_CHAT]));
    if let Some(user_email) = user_email {
        query = query.filter(Column::UserEmail.eq(user_email));
    }
    query
        .order_by_desc(Column::GrantedAt)
        .order_by_desc(Column::Id)
        .all(conn)
        .await
        .map_err(db_err)
}

/// The grants of `scope` under `prefix` newer than its stop mark, newest first; never the mark.
pub async fn list_scoped_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
) -> Result<Vec<Model>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Scope.eq(scope))
        .filter(Column::Operation.starts_with(prefix))
        .filter(Column::Operation.ne(prefix));
    if let Some(mark) = stop_mark_with(conn, org_id, scope, prefix).await? {
        query = query.filter(Column::GrantedAt.gt(mark));
    }
    query
        .order_by_desc(Column::GrantedAt)
        .order_by_desc(Column::Id)
        .all(conn)
        .await
        .map_err(db_err)
}

/// When the grants under `prefix` were last stopped, if ever.
pub async fn stop_mark_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
) -> Result<Option<i64>, errors::Error> {
    let marks = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Scope.eq(scope))
        .filter(Column::Operation.eq(prefix))
        .all(conn)
        .await
        .map_err(db_err)?;
    Ok(marks.iter().map(|m| m.granted_at).max())
}

/// Removes every row under `prefix`, the stop mark too; returns how many.
pub async fn delete_scoped_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Scope.eq(scope))
        .filter(Column::Operation.starts_with(prefix))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// The grants under `prefix` and their stop mark, as the other regions get them.
pub async fn replicated_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
) -> Result<Vec<Model>, errors::Error> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Scope.eq(scope))
        .filter(Column::Operation.starts_with(prefix))
        .order_by_asc(Column::Id)
        .all(conn)
        .await
        .map_err(db_err)
}

/// Stops the grants under `prefix`, leaving a stop mark (operation `prefix`, no step) at `at` or
/// the newest grant's time if later; returns how many grants stopped.
pub async fn stop_scoped_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
    by: &str,
    at: i64,
) -> Result<u64, errors::Error> {
    let held = replicated_with(conn, org_id, scope, prefix).await?;
    let at = held.iter().map(|g| g.granted_at).fold(at, i64::max);
    let stopped = held.iter().filter(|g| g.operation != prefix).count();
    delete_scoped_with(conn, org_id, scope, prefix).await?;
    let mark = Model {
        id: config::ider::ksuid(),
        org_id: fit(org_id, 256),
        user_email: String::new(),
        tool: String::new(),
        operation: fit(prefix, 128),
        scope: fit(scope, 16),
        chat_id: None,
        granted_by: fit(by, 256),
        granted_at: at,
    };
    insert_rows(conn, vec![mark]).await?;
    Ok(u64::try_from(stopped).unwrap_or_default())
}

/// A grant as the super-cluster queue carries it to the other regions.
pub fn to_json(grant: &Model) -> serde_json::Value {
    serde_json::json!({
        "id": grant.id,
        "org_id": grant.org_id,
        "user_email": grant.user_email,
        "tool": grant.tool,
        "operation": grant.operation,
        "scope": grant.scope,
        "chat_id": grant.chat_id,
        "granted_by": grant.granted_by,
        "granted_at": grant.granted_at,
    })
}

/// [to_json]'s grant back; `None` for anything else.
pub fn from_json(v: &serde_json::Value) -> Option<Model> {
    let text = |key: &str| v.get(key)?.as_str().map(str::to_string);
    Some(Model {
        id: text("id")?,
        org_id: text("org_id")?,
        user_email: text("user_email")?,
        tool: text("tool")?,
        operation: text("operation")?,
        scope: text("scope")?,
        chat_id: text("chat_id"),
        granted_by: text("granted_by")?,
        granted_at: v.get("granted_at")?.as_i64()?,
    })
}

/// Merges another region's grants under `prefix` into this region's: the later stop mark of the
/// two stays, and a grant from either side stays only when it is newer than that mark.
pub async fn merge_scoped_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    scope: &str,
    prefix: &str,
    incoming: &[Model],
) -> Result<(), errors::Error> {
    let held = replicated_with(conn, org_id, scope, prefix).await?;
    let incoming = incoming
        .iter()
        .filter(|g| g.org_id == org_id && g.scope == scope && g.operation.starts_with(prefix));
    let mut rows: Vec<Model> = Vec::new();
    for row in held.iter().chain(incoming) {
        if !rows.iter().any(|r| r.id == row.id) {
            rows.push(row.clone());
        }
    }
    let mark = rows
        .iter()
        .filter(|g| g.operation == prefix)
        .max_by_key(|g| (g.granted_at, g.id.clone()))
        .cloned();
    let cut = mark.as_ref().map(|m| m.granted_at);
    rows.retain(|g| g.operation != prefix && cut.is_none_or(|at| g.granted_at > at));
    rows.extend(mark);
    delete_scoped_with(conn, org_id, scope, prefix).await?;
    insert_rows(conn, rows).await
}

/// The caller's grants that apply in `chat_id`: every `always` one and that chat's own.
pub async fn active_for_turn(
    org_id: &str,
    user_email: &str,
    chat_id: Option<&str>,
) -> Result<Vec<Model>, errors::Error> {
    active_for_turn_with(get_orm_client_ro().await, org_id, user_email, chat_id).await
}

pub async fn active_for_turn_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: &str,
    chat_id: Option<&str>,
) -> Result<Vec<Model>, errors::Error> {
    let mut scope = Condition::any().add(Column::Scope.eq(SCOPE_ALWAYS));
    if let Some(chat_id) = chat_id {
        scope = scope.add(
            Condition::all()
                .add(Column::Scope.eq(SCOPE_CHAT))
                .add(Column::ChatId.eq(chat_id)),
        );
    }
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserEmail.eq(user_email))
        .filter(scope)
        .order_by_desc(Column::GrantedAt)
        .all(conn)
        .await
        .map_err(db_err)
}

/// `false` when no such grant exists.
pub async fn delete(org_id: &str, id: &str) -> Result<bool, errors::Error> {
    delete_with(get_orm_client_rw().await, org_id, id).await
}

pub async fn delete_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<bool, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected > 0)
}

/// Removes `user_email`'s grants, whatever its case, in `org_id` or every org it leaves.
pub async fn delete_for_member(
    org_id: Option<&str>,
    user_email: &str,
) -> Result<u64, errors::Error> {
    delete_for_member_with(get_orm_client_rw().await, org_id, user_email).await
}

pub async fn delete_for_member_with<C: ConnectionTrait>(
    conn: &C,
    org_id: Option<&str>,
    user_email: &str,
) -> Result<u64, errors::Error> {
    let mut delete = Entity::delete_many();
    if let Some(org_id) = org_id {
        delete = delete.filter(Column::OrgId.eq(org_id));
    }
    let result = delete
        .filter(Expr::expr(Func::lower(Expr::col(Column::UserEmail))).eq(user_email.to_lowercase()))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Remove every row of `org_id`, for the org's deletion; returns how many.
pub async fn delete_by_org(org_id: &str) -> Result<u64, errors::Error> {
    delete_by_org_with(get_orm_client_rw().await, org_id).await
}

pub async fn delete_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

async fn insert_rows<C: ConnectionTrait>(conn: &C, rows: Vec<Model>) -> Result<(), errors::Error> {
    if rows.is_empty() {
        return Ok(());
    }
    let rows: Vec<ActiveModel> = rows
        .into_iter()
        .map(|g| ActiveModel {
            id: Set(g.id),
            org_id: Set(g.org_id),
            user_email: Set(g.user_email),
            tool: Set(g.tool),
            operation: Set(g.operation),
            scope: Set(g.scope),
            chat_id: Set(g.chat_id),
            granted_by: Set(g.granted_by),
            granted_at: Set(g.granted_at),
        })
        .collect();
    Entity::insert_many(rows).exec(conn).await.map_err(db_err)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, Schema};

    use super::*;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        db
    }

    fn grant<'a>(user: &'a str, scope: &'a str, chat_id: Option<&'a str>) -> NewGrant<'a> {
        NewGrant {
            org_id: "o",
            user_email: user,
            tool: "UpdateDashboard",
            operation: "update",
            scope,
            chat_id,
            granted_by: user,
        }
    }

    #[tokio::test]
    async fn the_same_grant_is_stored_once() {
        let db = db().await;
        let first = insert_with(&db, &grant("a@x", SCOPE_ALWAYS, None), 1)
            .await
            .unwrap();
        let again = insert_with(&db, &grant("a@x", SCOPE_ALWAYS, None), 2)
            .await
            .unwrap();
        assert_eq!(first.id, again.id);
        assert_eq!(list_with(&db, "o", None).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_turn_sees_only_its_callers_always_grants_and_its_own_chats() {
        let db = db().await;
        let always = insert_with(&db, &grant("a@x", SCOPE_ALWAYS, None), 1)
            .await
            .unwrap();
        let this_chat = insert_with(&db, &grant("a@x", SCOPE_CHAT, Some("c1")), 2)
            .await
            .unwrap();
        insert_with(&db, &grant("a@x", SCOPE_CHAT, Some("c2")), 3)
            .await
            .unwrap();
        insert_with(&db, &grant("b@x", SCOPE_ALWAYS, None), 4)
            .await
            .unwrap();
        let standing = NewGrant {
            operation: "f1:s1",
            ..grant("a@x", SCOPE_AUTORESOLVE, None)
        };
        insert_with(&db, &standing, 5).await.unwrap();
        let ids = |grants: Vec<Model>| grants.into_iter().map(|g| g.id).collect::<Vec<_>>();
        let active = active_for_turn_with(&db, "o", "a@x", Some("c1"))
            .await
            .unwrap();
        assert_eq!(ids(active), vec![this_chat.id, always.id.clone()]);
        let no_chat = active_for_turn_with(&db, "o", "a@x", None).await.unwrap();
        assert_eq!(ids(no_chat), vec![always.id]);
        assert_eq!(list_with(&db, "o", Some("b@x")).await.unwrap().len(), 1);
        assert_eq!(list_with(&db, "o", Some("a@x")).await.unwrap().len(), 3);
    }

    #[tokio::test]
    async fn a_stop_mark_keeps_a_late_copy_from_bringing_back_a_stopped_grant() {
        let db = db().await;
        let standing = |operation| NewGrant {
            operation,
            ..grant("a@x", SCOPE_AUTORESOLVE, None)
        };
        let stopped = insert_with(&db, &standing("f1:s1"), 6).await.unwrap();
        let other = insert_with(&db, &standing("f2:s1"), 2).await.unwrap();
        // A clock behind the grant's still stops it: the mark takes the grant's time.
        let count = stop_scoped_with(&db, "o", SCOPE_AUTORESOLVE, "f1:", "b@x", 5).await;
        assert_eq!(count.unwrap(), 1);
        let at = |id: &str, operation: &str, granted_at| Model {
            id: id.into(),
            operation: operation.into(),
            granted_at,
            ..stopped.clone()
        };
        // (what another region sends, the grants held after it)
        let steps: [(&str, Vec<Model>, Vec<&str>); 4] = [
            (
                "a late copy of the stopped grant",
                vec![stopped.clone()],
                vec![],
            ),
            (
                "a grant made elsewhere after the Stop",
                vec![stopped.clone(), at("g7", "f1:s7", 7)],
                vec!["g7"],
            ),
            (
                "a later Stop from elsewhere",
                vec![at("m8", "f1:", 8)],
                vec![],
            ),
            (
                "an older Stop and a newer grant",
                vec![at("m3", "f1:", 3), at("g9", "f1:s9", 9)],
                vec!["g9"],
            ),
        ];
        for (name, set, want) in steps {
            merge_scoped_with(&db, "o", SCOPE_AUTORESOLVE, "f1:", &set)
                .await
                .unwrap();
            let held = list_scoped_with(&db, "o", SCOPE_AUTORESOLVE, "f1:")
                .await
                .unwrap();
            let held: Vec<&str> = held.iter().map(|g| g.id.as_str()).collect();
            assert_eq!(held, want, "{name}");
        }
        // An approval that waited on the Stop commits a grant older than its mark; it is not used.
        insert_with(&db, &standing("f1:s4"), 4).await.unwrap();
        let held = list_scoped_with(&db, "o", SCOPE_AUTORESOLVE, "f1:").await;
        assert_eq!(
            held.unwrap()
                .iter()
                .map(|g| g.id.as_str())
                .collect::<Vec<_>>(),
            ["g9"]
        );
        let marks = replicated_with(&db, "o", SCOPE_AUTORESOLVE, "f1:")
            .await
            .unwrap();
        let marks: Vec<i64> = marks
            .iter()
            .filter(|g| g.operation == "f1:")
            .map(|g| g.granted_at)
            .collect();
        assert_eq!(marks, [8]);
        assert!(get_with(&db, "o", &other.id).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn delete_reports_whether_a_grant_went() {
        let db = db().await;
        let g = insert_with(&db, &grant("a@x", SCOPE_ALWAYS, None), 1)
            .await
            .unwrap();
        assert!(!delete_with(&db, "other", &g.id).await.unwrap());
        assert!(delete_with(&db, "o", &g.id).await.unwrap());
        assert!(get_with(&db, "o", &g.id).await.unwrap().is_none());
    }
    #[tokio::test]
    async fn a_member_who_leaves_the_org_takes_no_grant_back_with_them() {
        let db = db().await;
        insert_with(&db, &grant("A@x", SCOPE_ALWAYS, None), 1)
            .await
            .unwrap();
        insert_with(&db, &grant("a@x", SCOPE_CHAT, Some("c1")), 2)
            .await
            .unwrap();
        let kept = insert_with(&db, &grant("b@x", SCOPE_ALWAYS, None), 3)
            .await
            .unwrap();
        assert_eq!(
            delete_for_member_with(&db, Some("other"), "a@x")
                .await
                .unwrap(),
            0
        );
        assert_eq!(
            delete_for_member_with(&db, Some("o"), "a@X").await.unwrap(),
            2
        );
        assert!(
            active_for_turn_with(&db, "o", "a@x", Some("c1"))
                .await
                .unwrap()
                .is_empty()
        );
        let left = list_with(&db, "o", None).await.unwrap();
        assert_eq!(
            left.into_iter().map(|g| g.id).collect::<Vec<_>>(),
            [kept.id]
        );
    }
}
