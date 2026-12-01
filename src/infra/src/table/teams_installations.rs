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

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DbErr, EntityTrait,
    FromQueryResult, QueryFilter, QueryOrder, QuerySelect, Set, Statement, TransactionTrait,
    sea_query::Expr,
};

use super::entity::{
    teams_connect_tokens as tokens,
    teams_installations::{ActiveModel, Column, Entity, Model},
};

pub async fn by_id(conn: &impl ConnectionTrait, id: &str) -> Result<Option<Model>, DbErr> {
    Entity::find_by_id(id).one(conn).await
}

pub async fn by_tenant(conn: &impl ConnectionTrait, tenant: &str) -> Result<Option<Model>, DbErr> {
    Entity::find()
        .filter(Column::TenantId.eq(tenant))
        .one(conn)
        .await
}

pub async fn by_org(conn: &impl ConnectionTrait, org: &str) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org))
        .order_by_asc(Column::TenantId)
        .all(conn)
        .await
}

pub async fn insert(conn: &impl ConnectionTrait, mut installation: Model) -> Result<Model, DbErr> {
    installation.credential_ref = None;
    ActiveModel::from(installation).insert(conn).await
}

pub async fn revoke(
    conn: &impl ConnectionTrait,
    org: &str,
    tenant: &str,
    now: i64,
) -> Result<bool, DbErr> {
    Entity::update_many()
        .col_expr(Column::RevokedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org))
        .filter(Column::TenantId.eq(tenant))
        .filter(Column::RevokedAt.is_null())
        .exec(conn)
        .await
        .map(|result| result.rows_affected != 0)
}

pub async fn delete_by_org(conn: &impl TransactionTrait, org: &str) -> Result<(), DbErr> {
    let txn = conn.begin().await?;
    let installations = Entity::delete_many().filter(Column::OrgId.eq(org));
    let tenants: Vec<String> =
        super::delete_returning(&txn, installations, &[Column::TenantId]).await?;
    if !tenants.is_empty() {
        tokens::Entity::delete_many()
            .filter(tokens::Column::TenantId.is_in(tenants))
            .exec(&txn)
            .await?;
    }
    txn.commit().await
}

pub async fn insert_token(
    conn: &impl TransactionTrait,
    hash: &str,
    tenant_id: &str,
    conversation_id: &str,
    expires_at: i64,
) -> Result<(), DbErr> {
    let txn = conn.begin().await?;
    // A token already in flight must commit before teardown deletes its tenant.
    let installation = Entity::find()
        .filter(Column::TenantId.eq(tenant_id))
        .filter(Column::RevokedAt.is_null())
        .lock_shared()
        .one(&txn)
        .await?;
    if installation.is_none() {
        return Err(DbErr::RecordNotFound(
            "Active Teams tenant installation".to_owned(),
        ));
    }
    tokens::ActiveModel {
        token_hash: Set(hash.to_owned()),
        tenant_id: Set(tenant_id.to_owned()),
        conversation_id: Set(conversation_id.to_owned()),
        expires_at: Set(expires_at),
        used_at: Set(None),
    }
    .insert(&txn)
    .await?;
    txn.commit().await
}

pub async fn consume_token(
    conn: &impl ConnectionTrait,
    hash: &str,
    now: i64,
) -> Result<Option<tokens::Model>, DbErr> {
    tokens::Model::find_by_statement(consume_statement(hash, now))
        .one(conn)
        .await
}

pub async fn purge_expired(conn: &impl ConnectionTrait, now: i64) -> Result<u64, DbErr> {
    tokens::Entity::delete_many()
        .filter(tokens::Column::ExpiresAt.lte(now))
        .exec(conn)
        .await
        .map(|result| result.rows_affected)
}

pub async fn delete_tokens_by_tenant(
    conn: &impl ConnectionTrait,
    tenant: &str,
) -> Result<u64, DbErr> {
    tokens::Entity::delete_many()
        .filter(tokens::Column::TenantId.eq(tenant))
        .exec(conn)
        .await
        .map(|result| result.rows_affected)
}

fn consume_statement(hash: &str, now: i64) -> Statement {
    Statement::from_sql_and_values(
        DatabaseBackend::Postgres,
        "UPDATE teams_connect_tokens SET used_at = $2
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
         RETURNING token_hash, tenant_id, conversation_id, expires_at, used_at",
        [hash.into(), now.into()],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_claim_updates_and_returns_only_an_unused_unexpired_token() {
        let statement = consume_statement("token-hash", 42);
        assert_eq!(
            statement
                .sql
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" "),
            concat!(
                "UPDATE teams_connect_tokens SET used_at = $2 ",
                "WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2 ",
                "RETURNING token_hash, tenant_id, conversation_id, expires_at, used_at",
            ),
        );
        assert_eq!(
            statement.values.unwrap().0,
            vec![
                sea_orm::Value::from("token-hash"),
                sea_orm::Value::from(42_i64)
            ]
        );
    }
}
