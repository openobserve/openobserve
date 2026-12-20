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

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, Schema, Set,
    sea_query::{Expr, OnConflict},
};
use sea_orm_migration::{MigratorTrait, seaql_migrations};

use super::{
    entity::sessions::{ActiveModel, Column, Entity, Model},
    migration::Migrator,
};
use crate::{db::get_orm_client_rw, errors};

// The entity already has this column, and SQLite would add it again if the migration ran later.
const EXPIRES_AT_MIGRATION: &str = "m20251218_000001_add_expires_at_to_sessions";

/// Creates the table outside the migrations, for tests, and marks its column migration as run.
pub async fn create_table() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let builder = client.get_database_backend();
    let stmt = Schema::new(builder)
        .create_table_from_entity(Entity)
        .if_not_exists()
        .take();
    client.execute(builder.build(&stmt)).await?;
    Migrator::install(client).await?;
    seaql_migrations::Entity::insert(seaql_migrations::ActiveModel {
        version: Set(EXPIRES_AT_MIGRATION.to_string()),
        applied_at: Set(chrono::Utc::now().timestamp()),
    })
    .on_conflict(
        OnConflict::column(seaql_migrations::Column::Version)
            .do_nothing()
            .to_owned(),
    )
    .do_nothing()
    .exec(client)
    .await?;
    Ok(())
}

/// Gets a session by session_id, on the writer: a replica that lags would answer a revoked row.
pub async fn get(session_id: &str) -> Result<Option<Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let session = Entity::find()
        .filter(Column::SessionId.eq(session_id))
        .one(client)
        .await?;
    Ok(session)
}

/// Creates or updates a session; `login_at` (µs) lands in `created_at`, which an update keeps.
pub async fn set_with_expiry(
    session_id: &str,
    access_token: &str,
    login_at: i64,
    expires_at: i64,
) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    // Use atomic upsert to avoid race conditions
    let active_model = ActiveModel {
        session_id: Set(session_id.to_string()),
        access_token: Set(access_token.to_string()),
        created_at: Set(login_at),
        updated_at: Set(now),
        expires_at: Set(expires_at),
    };

    let result = Entity::insert(active_model)
        .on_conflict(
            OnConflict::column(Column::SessionId)
                .update_columns([Column::AccessToken, Column::UpdatedAt, Column::ExpiresAt])
                .to_owned(),
        )
        .exec(client)
        .await;

    match result {
        Ok(_) => Ok(()),
        Err(e) => {
            log::error!("[DB] Failed to insert/update session: id={session_id}, error={e}");
            Err(e.into())
        }
    }
}

/// Deletes a session by session_id; `false` when no row held it.
pub async fn delete(session_id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    let result = Entity::delete_many()
        .filter(Column::SessionId.eq(session_id))
        .exec(client)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Every row whose id lies in `first..=last`, read on the writer.
pub async fn list_id_range(first: &str, last: &str) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::SessionId.gte(first))
        .filter(Column::SessionId.lte(last))
        .all(get_orm_client_rw().await)
        .await?)
}

/// Deletes every row whose id lies in `first..=last`, in one primary-key range statement, and
/// returns their ids.
pub async fn delete_id_range(first: &str, last: &str) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_rw().await;
    let delete = Entity::delete_many()
        .filter(Column::SessionId.gte(first))
        .filter(Column::SessionId.lte(last));
    Ok(super::delete_returning(client, delete, &[Column::SessionId]).await?)
}

/// Deletes every session holding exactly `access_token` and returns their ids, in one statement.
pub async fn delete_by_access_token(access_token: &str) -> Result<Vec<String>, errors::Error> {
    Ok(delete_by_access_token_on(get_orm_client_rw().await, access_token).await?)
}

/// [`delete_by_access_token`] on `conn`, so a user write can end the sessions in its transaction.
pub async fn delete_by_access_token_on<C: ConnectionTrait>(
    conn: &C,
    access_token: &str,
) -> Result<Vec<String>, sea_orm::DbErr> {
    let delete = Entity::delete_many().filter(Column::AccessToken.eq(access_token));
    super::delete_returning(conn, delete, &[Column::SessionId]).await
}

/// Moves the session `old_id` to `new_id` with `new_token` while it still holds `old_token`, in
/// one statement; `false` when another refresh, a sign-out or a revoke got to it first.
pub async fn renew(
    old_id: &str,
    old_token: &str,
    new_id: &str,
    new_token: &str,
    expires_at: i64,
) -> Result<bool, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    // Moving the row, not inserting a new one, keeps one live row per sign-in, which a concurrent
    // range delete follows to its new id instead of missing an insert its snapshot cannot see.
    let moved = Entity::update_many()
        .col_expr(Column::SessionId, Expr::value(new_id))
        .col_expr(Column::AccessToken, Expr::value(new_token))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .col_expr(Column::ExpiresAt, Expr::value(expires_at))
        .filter(Column::SessionId.eq(old_id))
        .filter(Column::AccessToken.eq(old_token))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(moved.rows_affected == 1)
}

/// Lists all sessions
pub async fn list() -> Result<Vec<Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let sessions = Entity::find().all(client).await?;
    Ok(sessions)
}

/// Deletes all expired sessions from the database
/// This is more efficient than deleting one at a time
pub async fn delete_expired() -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    let result = Entity::delete_many()
        .filter(Column::ExpiresAt.lt(now))
        .exec(client)
        .await?;

    Ok(result.rows_affected)
}
