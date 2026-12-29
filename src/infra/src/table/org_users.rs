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

use core::convert::Into;

use config::{
    ider,
    meta::{
        organization::OrganizationType,
        user::{UserRole, UserType},
    },
};
use sea_orm::{
    ColumnTrait, EntityTrait, FromQueryResult, Order, PaginatorTrait, QueryFilter, QueryOrder,
    QuerySelect, QueryTrait, Schema, Set, TransactionTrait,
    entity::prelude::*,
    sea_query::{Func, LockType, Query, SimpleExpr},
};
use serde::{Deserialize, Serialize};

use super::{
    entity::{
        org_users::{ActiveModel, Column, Entity, Model},
        organizations, users,
    },
    sso_write_guard,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

/// The most members one `remove_listed_members` call reads back.
pub const LEFT_PAGE: u64 = 100;

#[derive(Debug, Clone)]
pub struct OrgUserRecord {
    pub email: String,
    pub org_id: String,
    pub role: UserRole,
    pub token: String,
    pub rum_token: Option<String>,
    pub created_at: i64,
    pub allow_static_token: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct OrgUserPut {
    pub email: String,
    pub org_id: String,
    pub role: UserRole,
    pub token: String,
    pub rum_token: Option<String>,
}

impl OrgUserRecord {
    pub fn new(
        org_id: &str,
        user_email: &str,
        role: UserRole,
        token: &str,
        rum_token: Option<String>,
    ) -> Self {
        Self {
            org_id: org_id.to_string(),
            email: user_email.to_string(),
            role,
            token: token.to_string(),
            rum_token,
            created_at: chrono::Utc::now().timestamp_micros(),
            allow_static_token: true, // Default to true for backward compatibility
        }
    }
}

impl From<Model> for OrgUserRecord {
    fn from(model: Model) -> Self {
        Self {
            email: model.email,
            org_id: model.org_id,
            role: model.role.into(),
            token: model.token,
            rum_token: model.rum_token,
            created_at: model.created_at,
            allow_static_token: model.allow_static_token,
        }
    }
}

/// A membership `remove_listed_members` deleted, and whether its user went with it.
#[derive(Debug, PartialEq)]
pub struct RemovedMember {
    pub email: String,
    pub role: UserRole,
    pub user_removed: bool,
}

/// A membership `remove_listed_members` removes, and the users row id its user must still have.
#[derive(Clone, Copy, Debug)]
pub struct ListedMember<'a> {
    pub email: &'a str,
    /// `None` removes it whatever row the user has now.
    pub account_id: Option<&'a str>,
}

/// A membership the org still holds.
#[derive(Clone, Debug, PartialEq)]
pub struct OrgMember {
    pub email: String,
    pub role: UserRole,
}

/// Which of the org's members `remove_listed_members` reads back after its delete.
#[derive(Clone, Copy, Debug)]
pub enum LeftMembers<'a> {
    Skip,
    /// Up to `LEFT_PAGE` members by email, each after the given one.
    After(Option<&'a str>),
}

/// What `remove_listed_members` did, and the page of members it read back.
#[derive(Debug)]
pub struct ListedRemoval {
    pub removed: Vec<RemovedMember>,
    pub left: Vec<OrgMember>,
}

#[derive(Debug)]
pub struct UserOrgExpandedRecord {
    pub email: String,
    pub org_id: String,
    pub role: UserRole,
    pub token: String,
    pub rum_token: Option<String>,
    pub created_at: i64,
    pub org_name: String,
    pub org_type: OrganizationType,
    pub allow_static_token: bool,
    /// The org's own creation time; `created_at` is the membership time.
    pub org_created_at: i64,
}

impl FromQueryResult for UserOrgExpandedRecord {
    fn from_query_result(result: &QueryResult, pre: &str) -> Result<Self, DbErr> {
        let email = result.try_get(pre, "email")?;
        let org_id = result.try_get(pre, "org_id")?;
        let role: i16 = result.try_get(pre, "role")?;
        let token = result.try_get(pre, "token")?;
        let rum_token = result.try_get(pre, "rum_token")?;
        let created_at = result.try_get(pre, "created_at")?;
        let org_name = result.try_get(pre, "org_name")?;
        let org_type: i16 = result.try_get(pre, "org_type")?;
        let allow_static_token: bool = result.try_get(pre, "allow_static_token").unwrap_or(true);
        let org_created_at = result.try_get(pre, "org_created_at")?;

        Ok(Self {
            email,
            org_id,
            role: role.into(),
            token,
            rum_token,
            created_at,
            org_name,
            org_type: org_type.into(),
            allow_static_token,
            org_created_at,
        })
    }
}

#[derive(Debug)]
pub struct OrgUserExpandedRecord {
    pub email: String,
    pub first_name: String,
    pub last_name: String,
    pub user_type: UserType,
    pub password: String,
    pub salt: String,
    pub password_ext: Option<String>,
    pub org_id: String,
    pub role: UserRole,
    pub token: String,
    pub rum_token: Option<String>,
    pub created_at: i64,
}

impl FromQueryResult for OrgUserExpandedRecord {
    fn from_query_result(res: &QueryResult, pre: &str) -> Result<Self, DbErr> {
        let email = res.try_get(pre, "email")?;
        let first_name = res.try_get(pre, "first_name")?;
        let last_name = res.try_get(pre, "last_name")?;
        let user_type: i16 = res.try_get(pre, "user_type")?;
        let password = res.try_get(pre, "password")?;
        let salt = res.try_get(pre, "salt")?;
        let password_ext = res.try_get(pre, "password_ext")?;
        let org_id = res.try_get(pre, "org_id")?;
        let role: i16 = res.try_get(pre, "role")?;
        let token = res.try_get(pre, "token")?;
        let rum_token = res.try_get(pre, "rum_token")?;
        let created_at = res.try_get(pre, "created_at")?;

        Ok(Self {
            email,
            first_name,
            last_name,
            user_type: user_type.into(),
            password,
            salt,
            password_ext,
            org_id,
            role: role.into(),
            token,
            rum_token,
            created_at,
        })
    }
}

pub async fn create_table() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let builder = client.get_database_backend();

    let schema = Schema::new(builder);
    let create_table_stmt = schema
        .create_table_from_entity(Entity)
        .if_not_exists()
        .take();

    client
        .execute(builder.build(&create_table_stmt))
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(())
}

pub async fn add(
    org_id: &str,
    user_email: &str,
    role: UserRole,
    token: &str,
    rum_token: Option<String>,
) -> Result<(), errors::Error> {
    add_with_flags(org_id, user_email, role, token, rum_token, true).await
}

pub async fn add_with_flag(
    org_id: &str,
    user_email: &str,
    role: UserRole,
    token: &str,
    rum_token: Option<String>,
) -> Result<(), errors::Error> {
    add_with_flags(org_id, user_email, role, token, rum_token, true).await
}

pub async fn add_with_flags(
    org_id: &str,
    user_email: &str,
    role: UserRole,
    token: &str,
    rum_token: Option<String>,

    allow_static_token: bool,
) -> Result<(), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let role: i16 = role.into();
    let held = sso_write_guard::held_row(user_email);
    let record = ActiveModel {
        org_id: Set(org_id.to_string()),
        email: Set(held.clone().unwrap_or_else(|| user_email.to_string())),
        role: Set(role),
        token: Set(token.to_string()),
        rum_token: Set(rum_token),
        created_at: Set(now),
        updated_at: Set(now),
        id: Set(ider::ksuid()),

        allow_static_token: Set(allow_static_token),
    };

    let insert = Entity::insert(record);
    let added = sso_write_guard::AfterWrite::Added(org_id, user_email);
    let client = get_orm_client_rw().await;
    let inserted = match held {
        Some(row) => {
            sso_write_guard::exec_locked_with(client, &row, insert.as_query(), added, false).await
        }
        None => {
            sso_write_guard::exec_any_spelling_locked_with(
                client,
                user_email,
                insert.as_query(),
                added,
                false,
            )
            .await
        }
    };
    match inserted {
        Ok(_) => Ok(()),
        Err(e) => match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => Ok(()),
            _ => Err(Error::DbError(DbError::SeaORMError(e.to_string()))),
        },
    }
}

/// Removes the membership and the user's AI memory in that org in one transaction. [strong]
pub async fn remove(org_id: &str, email: &str) -> Result<(), errors::Error> {
    remove_bounding(org_id, email, false).await
}

/// [`remove`]; with `bounded`, under a user delete's lock and statement timeouts.
pub async fn remove_bounding(
    org_id: &str,
    email: &str,
    bounded: bool,
) -> Result<(), errors::Error> {
    let held = sso_write_guard::held_row(email);
    remove_on(
        get_orm_client_rw().await,
        org_id,
        email,
        held.as_deref(),
        bounded,
    )
    .await
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn remove_by_user(email: &str) -> Result<(), errors::Error> {
    let delete = |email_is: SimpleExpr| Entity::delete_many().filter(email_is);
    match sso_write_guard::held_row(email) {
        Some(row) => {
            let delete = delete(Column::Email.eq(&row));
            sso_write_guard::exec_locked(&row, delete.as_query()).await
        }
        None => {
            let delete = delete(email_eq_ignoring_case(email));
            sso_write_guard::exec_any_spelling_locked(email, delete.as_query()).await
        }
    }
    .map(|_| ())
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn update(
    org_id: &str,
    email: &str,
    role: UserRole,
    token: &str,
    rum_token: Option<String>,
) -> Result<(), errors::Error> {
    // There can be only one record with one org_id and email.
    // Hence the below updates only one record.
    let update = |email_is: SimpleExpr| {
        Entity::update_many()
            .col_expr(Column::Role, Expr::value(role as i16))
            .col_expr(Column::Token, Expr::value(token.to_string()))
            .col_expr(Column::RumToken, Expr::value(rum_token.clone()))
            .col_expr(
                Column::UpdatedAt,
                Expr::value(chrono::Utc::now().timestamp_micros()),
            )
            .filter(Column::OrgId.eq(org_id))
            .filter(email_is)
    };
    match sso_write_guard::held_row(email) {
        Some(row) => {
            let update = update(Column::Email.eq(&row));
            sso_write_guard::exec_locked(&row, update.as_query()).await
        }
        None => {
            let update = update(email_eq_ignoring_case(email));
            sso_write_guard::exec_any_spelling_locked(email, update.as_query()).await
        }
    }
    .map(|_| ())
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn update_rum_token(
    org_id: &str,
    email: &str,
    rum_token: &str,
) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    // There can be only one record with one org_id and email.
    // Hence the below updates only one record.
    Entity::update_many()
        .col_expr(Column::RumToken, Expr::value(Some(rum_token.to_string())))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(chrono::Utc::now().timestamp_micros()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase()))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(())
}

pub async fn update_token(org_id: &str, email: &str, token: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    // There can be only one record with one org_id and email.
    // Hence the below updates only one record.
    Entity::update_many()
        .col_expr(Column::Token, Expr::value(token.to_string()))
        .col_expr(
            Column::UpdatedAt,
            Expr::value(chrono::Utc::now().timestamp_micros()),
        )
        .filter(Column::OrgId.eq(org_id))
        .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase()))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(())
}

pub async fn get(org_id: &str, email: &str) -> Result<OrgUserRecord, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase()))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("User not found".to_string())))?;

    Ok(OrgUserRecord::from(record))
}

pub async fn get_optional(
    org_id: &str,
    email: &str,
) -> Result<Option<OrgUserRecord>, errors::Error> {
    get_optional_on(get_orm_client_ro().await, org_id, email).await
}

/// [`get_optional`] from the primary, for gates that must not trail a lagging replica.
pub async fn get_optional_primary(
    org_id: &str,
    email: &str,
) -> Result<Option<OrgUserRecord>, errors::Error> {
    get_optional_on(get_orm_client_rw().await, org_id, email).await
}

fn email_eq_ignoring_case(email: &str) -> SimpleExpr {
    Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase())
}

async fn list_orgs_where(filter: SimpleExpr) -> Result<Vec<UserOrgExpandedRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .filter(filter)
        .order_by(Column::CreatedAt, Order::Desc)
        .inner_join(super::entity::organizations::Entity)
        .select_only()
        .column(Column::Email)
        .column(Column::OrgId)
        .column(Column::Role)
        .column(Column::Token)
        .column(Column::RumToken)
        .column(Column::CreatedAt)
        .column(organizations::Column::OrgName)
        .column(organizations::Column::OrgType)
        .column(Column::AllowStaticToken)
        .column_as(organizations::Column::CreatedAt, "org_created_at")
        .into_model::<UserOrgExpandedRecord>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(records)
}

async fn get_optional_on(
    client: &DatabaseConnection,
    org_id: &str,
    email: &str,
) -> Result<Option<OrgUserRecord>, errors::Error> {
    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Expr::expr(Func::lower(Expr::col(Column::Email))).eq(email.to_lowercase()))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(record.map(OrgUserRecord::from))
}

pub async fn get_admin(org_id: &str) -> Result<OrgUserRecord, errors::Error> {
    let client = get_orm_client_ro().await;
    let user = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Role.eq(UserRole::Admin as i16))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("User not found".to_string())))?;

    Ok(OrgUserRecord::from(user))
}

#[derive(Debug, Clone)]
pub struct OrgAdminContact {
    pub org_id: String,
    pub email: String,
    pub first_name: String,
}

impl FromQueryResult for OrgAdminContact {
    fn from_query_result(res: &QueryResult, pre: &str) -> Result<Self, DbErr> {
        Ok(Self {
            org_id: res.try_get(pre, "org_id")?,
            email: res.try_get(pre, "email")?,
            first_name: res.try_get(pre, "first_name")?,
        })
    }
}

/// Batched admin/owner lookup for a set of orgs — one query for the whole
/// list instead of calling `get_admin` per org. Used to label orgs with
/// their owner's identity (e.g. disambiguating two orgs that share a
/// display name in the org switcher).
pub async fn get_admins_for_orgs(
    org_ids: &[String],
) -> Result<Vec<OrgAdminContact>, errors::Error> {
    if org_ids.is_empty() {
        return Ok(vec![]);
    }
    let client = get_orm_client_ro().await;
    // Ordered so a multi-admin org deterministically resolves to the same owner (lowest email).
    let records = Entity::find()
        .filter(Column::OrgId.is_in(org_ids.to_vec()))
        .filter(Column::Role.eq(UserRole::Admin as i16))
        .inner_join(users::Entity)
        .select_only()
        .column(Column::OrgId)
        .column(users::Column::Email)
        .column(users::Column::FirstName)
        .order_by_asc(Column::OrgId)
        .order_by_asc(users::Column::Email)
        .into_model::<OrgAdminContact>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(records)
}

pub async fn get_expanded_user_org(
    org_id: &str,
    email: &str,
) -> Result<OrgUserExpandedRecord, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(
            Expr::expr(Func::lower(Expr::col((Entity, Column::Email)))).eq(email.to_lowercase()),
        )
        .inner_join(users::Entity)
        .select_only()
        .column(users::Column::Email)
        .column(users::Column::FirstName)
        .column(users::Column::LastName)
        .column(users::Column::UserType)
        .column(users::Column::Password)
        .column(users::Column::Salt)
        .column(users::Column::PasswordExt)
        .column(Column::OrgId)
        .column(Column::Role)
        .column(Column::Token)
        .column(Column::RumToken)
        .column(Column::CreatedAt)
        .column(Column::AllowStaticToken)
        .into_model::<OrgUserExpandedRecord>()
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| {
            Error::DbError(DbError::SeaORMError(
                "Organization user not found".to_string(),
            ))
        })?;

    Ok(record)
}

pub async fn get_user_by_rum_token(
    org_id: &str,
    rum_token: &str,
) -> Result<OrgUserExpandedRecord, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::RumToken.eq(rum_token))
        .filter(Column::OrgId.eq(org_id))
        .inner_join(users::Entity)
        .select_only()
        .column(users::Column::Email)
        .column(users::Column::FirstName)
        .column(users::Column::LastName)
        .column(users::Column::UserType)
        .column(users::Column::Password)
        .column(users::Column::Salt)
        .column(users::Column::PasswordExt)
        .column(Column::OrgId)
        .column(Column::Role)
        .column(Column::Token)
        .column(Column::RumToken)
        .column(Column::CreatedAt)
        .column(Column::AllowStaticToken)
        .into_model::<OrgUserExpandedRecord>()
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| {
            Error::DbError(DbError::SeaORMError(
                "Organization user not found".to_string(),
            ))
        })?;
    Ok(record)
}

pub async fn list_users_by_org(org_id: &str) -> Result<Vec<OrgUserRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .into_iter()
        .map(OrgUserRecord::from)
        .collect();

    Ok(records)
}

pub async fn list_orgs_by_user(email: &str) -> Result<Vec<UserOrgExpandedRecord>, errors::Error> {
    list_orgs_where(
        Expr::expr(Func::lower(Expr::col((Entity, Column::Email)))).eq(email.to_lowercase()),
    )
    .await
}

/// Every membership of the users row spelled `stored_email`, through the `(email, org_id)` index:
/// `org_users_user_email_fk` makes a membership's email that row's exact spelling.
pub async fn list_orgs_of_row(
    stored_email: &str,
) -> Result<Vec<UserOrgExpandedRecord>, errors::Error> {
    list_orgs_where(Expr::col((Entity, Column::Email)).eq(stored_email)).await
}

/// Reads on the writer, so a membership committed moments ago is never missed by replica lag.
pub async fn list_org_ids_by_user_on_writer(email: &str) -> Result<Vec<String>, errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::find()
        .filter(
            Expr::expr(Func::lower(Expr::col((Entity, Column::Email)))).eq(email.to_lowercase()),
        )
        .select_only()
        .column(Column::OrgId)
        .into_tuple::<String>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The (org, role) memberships stored under exactly `stored_email`, by org, read through `conn`.
pub async fn list_roles_of_row_on<C: ConnectionTrait>(
    conn: &C,
    stored_email: &str,
) -> Result<Vec<(String, UserRole)>, sea_orm::DbErr> {
    let rows: Vec<(String, i16)> = Entity::find()
        .filter(Column::Email.eq(stored_email))
        .select_only()
        .column(Column::OrgId)
        .column(Column::Role)
        .order_by(Column::OrgId, Order::Asc)
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .map(|(org_id, role)| (org_id, UserRole::from(role)))
        .collect())
}

pub async fn list(limit: Option<i64>) -> Result<Vec<OrgUserRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let mut res = Entity::find().order_by(Column::CreatedAt, Order::Desc);
    if let Some(limit) = limit {
        res = res.limit(limit as u64);
    }
    let records = res
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .into_iter()
        .map(OrgUserRecord::from)
        .collect();

    Ok(records)
}

pub async fn len() -> usize {
    let client = get_orm_client_ro().await;
    let len = Entity::find().count(client).await;

    match len {
        Ok(len) => len as usize,
        Err(e) => {
            log::error!("org_users len error: {e}");
            0
        }
    }
}

pub async fn clear() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(())
}

pub async fn is_empty() -> bool {
    len().await == 0
}

/// Removes the org's listed memberships whose user still has the listed row, and each user it
/// leaves in no org, in one transaction, which also reads the `left` page of its members.
pub async fn remove_listed_members(
    org_id: &str,
    listed: &[ListedMember<'_>],
    left: LeftMembers<'_>,
) -> Result<ListedRemoval, errors::Error> {
    let db_err = |e: DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let emails = still_recorded(&txn, listed).await.map_err(db_err)?;
    let members: Vec<(String, i16)> = if emails.is_empty() {
        vec![]
    } else {
        let delete = Entity::delete_many()
            .filter(Column::OrgId.eq(org_id))
            .filter(Column::Email.is_in(emails));
        super::delete_returning(&txn, delete, &[Column::Email, Column::Role])
            .await
            .map_err(db_err)?
    };
    let emails: Vec<String> = members.iter().map(|(email, _)| email.clone()).collect();
    let removed = remove_orphaned_users(&txn, &emails).await.map_err(db_err)?;
    let left = match left {
        LeftMembers::Skip => vec![],
        LeftMembers::After(after) => left_page(&txn, org_id, after).await.map_err(db_err)?,
    };
    txn.commit().await.map_err(db_err)?;
    let removed = members
        .into_iter()
        .map(|(email, role)| RemovedMember {
            user_removed: removed.contains(&email.to_lowercase()),
            email,
            role: role.into(),
        })
        .collect();
    Ok(ListedRemoval { removed, left })
}

/// The listed emails whose users row is still the listed one, its row locked on Postgres until the
/// delete commits; a row replaced since its listing keeps its membership.
async fn still_recorded<C: ConnectionTrait>(
    txn: &C,
    listed: &[ListedMember<'_>],
) -> Result<Vec<String>, DbErr> {
    let user_email = || {
        Expr::expr(Func::lower(Expr::col((
            users::Entity,
            users::Column::Email,
        ))))
    };
    let checked: Vec<String> = listed
        .iter()
        .filter(|member| member.account_id.is_some())
        .map(|member| member.email.to_lowercase())
        .collect();
    let mut rows: Vec<(String, String)> = Vec::new();
    if !checked.is_empty() {
        let mut query = users::Entity::find()
            .select_only()
            .column(users::Column::Email)
            .column(users::Column::Id)
            .filter(user_email().is_in(checked))
            .order_by(user_email(), Order::Asc);
        if txn.get_database_backend() != sea_orm::DatabaseBackend::Sqlite {
            query = query.lock(LockType::Update);
        }
        rows = query.into_tuple().all(txn).await?;
    }
    let kept = |member: &&ListedMember<'_>| {
        member.account_id.is_none_or(|id| {
            rows.iter()
                .any(|(email, row)| row == id && email.eq_ignore_ascii_case(member.email))
        })
    };
    Ok(listed
        .iter()
        .filter(kept)
        .map(|member| member.email.to_string())
        .collect())
}

/// Up to `LEFT_PAGE` of the org's members by email, after `after`.
async fn left_page<C: ConnectionTrait>(
    txn: &C,
    org_id: &str,
    after: Option<&str>,
) -> Result<Vec<OrgMember>, DbErr> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .select_only()
        .column(Column::Email)
        .column(Column::Role)
        .order_by(Column::Email, Order::Asc)
        .limit(LEFT_PAGE);
    if let Some(after) = after {
        query = query.filter(Column::Email.gt(after));
    }
    let rows: Vec<(String, i16)> = query.into_tuple().all(txn).await?;
    Ok(rows
        .into_iter()
        .map(|(email, role)| OrgMember {
            email,
            role: role.into(),
        })
        .collect())
}

/// Deletes each of `emails` whose user holds no membership any more, then the auth rows it returns.
async fn remove_orphaned_users<C: ConnectionTrait>(
    txn: &C,
    emails: &[String],
) -> Result<Vec<String>, DbErr> {
    if emails.is_empty() {
        return Ok(vec![]);
    }
    let user_email = || {
        Expr::expr(Func::lower(Expr::col((
            users::Entity,
            users::Column::Email,
        ))))
    };
    let lowered: Vec<String> = emails.iter().map(|e| e.to_lowercase()).collect();
    // Waits out an add's foreign-key share lock, so the check below sees its membership.
    if txn.get_database_backend() != sea_orm::DatabaseBackend::Sqlite {
        users::Entity::find()
            .select_only()
            .column(users::Column::Email)
            .filter(user_email().is_in(lowered.clone()))
            .order_by(user_email(), Order::Asc)
            .lock(LockType::Update)
            .into_tuple::<String>()
            .all(txn)
            .await?;
    }
    let membership = Query::select()
        .expr(Expr::val(1))
        .from(Entity)
        .and_where(
            Expr::expr(Func::lower(Expr::col((Entity, Column::Email)))).eq(Func::lower(Expr::col(
                (users::Entity, users::Column::Email),
            ))),
        )
        .to_owned();
    let delete = users::Entity::delete_many()
        .filter(user_email().is_in(lowered))
        .filter(Expr::exists(membership).not());
    let removed: Vec<String> =
        super::delete_returning(txn, delete, &[users::Column::Email]).await?;
    if removed.is_empty() {
        return Ok(vec![]);
    }
    super::user_password_history::delete_all_for_users_on(txn, &removed, false).await?;
    super::user_auth_state::delete_for_users_on(txn, &removed, false).await?;
    Ok(removed.into_iter().map(|e| e.to_lowercase()).collect())
}

// The membership row goes first: a private memory write holds it until that write commits.
async fn remove_on<C: TransactionTrait>(
    client: &C,
    org_id: &str,
    email: &str,
    held: Option<&str>,
    bounded: bool,
) -> Result<(), sea_orm::DbErr> {
    let removed = async {
        let txn = client.begin().await?;
        sso_write_guard::bound(&txn, bounded).await?;
        match held {
            Some(row) if !sso_write_guard::lock_external(&txn, row).await? => {
                txn.rollback().await?;
                return Err(sso_write_guard::lost(row));
            }
            Some(_) => {}
            None => sso_write_guard::lock_any_spelling(&txn, &[email.to_string()]).await?,
        }
        let member_is = || match held {
            Some(row) => Column::Email.eq(row),
            None => email_eq_ignoring_case(email),
        };
        let ids: Vec<String> = users::Entity::find()
            .select_only()
            .column(users::Column::Id)
            .filter(
                users::Column::Email.in_subquery(
                    Query::select()
                        .column(Column::Email)
                        .from(Entity)
                        .and_where(Column::OrgId.eq(org_id))
                        .and_where(member_is())
                        .to_owned(),
                ),
            )
            .into_tuple()
            .all(&txn)
            .await?;
        Entity::delete_many()
            .filter(Column::OrgId.eq(org_id))
            .filter(member_is())
            .exec(&txn)
            .await?;
        super::ai_memory::delete_users_memory_on(&txn, Some(org_id), &ids).await?;
        if held.is_some() {
            sso_write_guard::run_revocation().await?;
        }
        txn.commit().await
    }
    .await;
    if held.is_some()
        && let Err(e) = &removed
    {
        sso_write_guard::note_failure(e);
    }
    removed
}

#[cfg(test)]
mod tests {
    use config::meta::user::UserRole;

    use super::*;

    async fn members_db() -> sea_orm::DatabaseConnection {
        use crate::table::ai_memory::{add_member_for_test, insert_user_memory_for_test};
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        crate::table::migration::create_ai_memory_tables(&db)
            .await
            .unwrap();
        for org in ["org1", "org2"] {
            add_member_for_test(&db, org, "u1").await;
            insert_user_memory_for_test(&db, org, "u1").await;
        }
        db
    }

    async fn left(db: &sea_orm::DatabaseConnection, org: &str) -> [u64; 3] {
        use crate::table::entity::{ai_memory, ai_memory_revisions};
        let members = Entity::find()
            .filter(Column::OrgId.eq(org))
            .count(db)
            .await
            .unwrap();
        let memories = ai_memory::Entity::find()
            .filter(ai_memory::Column::Org.eq(org))
            .count(db)
            .await
            .unwrap();
        let revisions = ai_memory_revisions::Entity::find()
            .filter(ai_memory_revisions::Column::Org.eq(org))
            .count(db)
            .await
            .unwrap();
        [members, memories, revisions]
    }

    #[tokio::test]
    async fn leaving_an_org_takes_the_memory_there_with_the_membership_or_neither() {
        let db = members_db().await;
        db.execute_unprepared(
            "CREATE TRIGGER memory_delete_fails BEFORE DELETE ON ai_memory \
             BEGIN SELECT RAISE(ABORT, 'injected'); END",
        )
        .await
        .unwrap();
        assert!(
            remove_on(&db, "org1", "U1@Example.com", None, false)
                .await
                .is_err()
        );
        assert_eq!(left(&db, "org1").await, [1, 1, 1]);

        db.execute_unprepared("DROP TRIGGER memory_delete_fails")
            .await
            .unwrap();
        remove_on(&db, "org1", "U1@Example.com", None, false)
            .await
            .unwrap();
        assert_eq!(left(&db, "org1").await, [0, 0, 0]);
        assert_eq!(left(&db, "org2").await, [1, 1, 1]);
    }

    #[tokio::test]
    async fn leaving_an_org_takes_the_memory_of_every_case_variant_account_it_removes() {
        use crate::table::ai_memory::{add_member_for_test, insert_user_memory_for_test};
        // (held row, org1 left after, org1 memory of each account u1 / U1 left after)
        let rows = [
            (None, [0, 0, 0], [0, 0]),
            (Some("U1@example.com"), [1, 1, 1], [1, 0]),
        ];
        for (held, org1_left, memory_left) in rows {
            let db = members_db().await;
            add_member_for_test(&db, "org1", "U1").await;
            insert_user_memory_for_test(&db, "org1", "U1").await;
            users::Entity::update_many()
                .col_expr(users::Column::UserType, Expr::value(1i16))
                .exec(&db)
                .await
                .unwrap();
            remove_on(&db, "org1", "u1@example.com", held, false)
                .await
                .unwrap();
            assert_eq!(left(&db, "org1").await, org1_left, "{held:?}");
            let mut memory = [0; 2];
            for (slot, id) in memory.iter_mut().zip(["u1", "U1"]) {
                *slot = crate::table::entity::ai_memory::Entity::find()
                    .filter(crate::table::entity::ai_memory::Column::Org.eq("org1"))
                    .filter(crate::table::entity::ai_memory::Column::ScopeKey.eq(id))
                    .count(&db)
                    .await
                    .unwrap();
            }
            assert_eq!(memory, memory_left, "{held:?}");
            assert_eq!(left(&db, "org2").await, [1, 1, 1], "{held:?}");
        }
    }

    #[test]
    fn test_org_user_record_new_fields() {
        let r = OrgUserRecord::new(
            "org-1",
            "user@example.com",
            UserRole::Admin,
            "tok-abc",
            None,
        );
        assert_eq!(r.org_id, "org-1");
        assert_eq!(r.email, "user@example.com");
        assert_eq!(r.token, "tok-abc");
        assert!(r.rum_token.is_none());
        assert!(r.allow_static_token);
        assert!(r.created_at > 0);
    }

    #[test]
    fn test_org_user_record_new_with_rum_token() {
        let r = OrgUserRecord::new(
            "org-2",
            "admin@example.com",
            UserRole::Viewer,
            "tok-xyz",
            Some("rum-tok".to_string()),
        );
        assert_eq!(r.rum_token.as_deref(), Some("rum-tok"));
    }

    #[test]
    fn test_org_user_put_fields() {
        let p = OrgUserPut {
            email: "e@x.com".to_string(),
            org_id: "org-3".to_string(),
            role: UserRole::Editor,
            token: "t".to_string(),
            rum_token: None,
        };
        assert_eq!(p.org_id, "org-3");
        assert!(p.rum_token.is_none());
    }

    #[test]
    fn test_from_model_to_org_user_record() {
        use super::super::entity::org_users::Model;
        let model = Model {
            id: "ou-1".to_string(),
            email: "model@example.com".to_string(),
            org_id: "myorg".to_string(),
            role: 0, // maps to some UserRole variant
            token: "tok-xyz".to_string(),
            rum_token: Some("rum-abc".to_string()),
            created_at: 1_000_000,
            updated_at: 2_000_000,
            allow_static_token: true,
        };
        let rec = OrgUserRecord::from(model);
        assert_eq!(rec.email, "model@example.com");
        assert_eq!(rec.org_id, "myorg");
        assert_eq!(rec.token, "tok-xyz");
        assert_eq!(rec.rum_token.as_deref(), Some("rum-abc"));
        assert!(rec.allow_static_token);
        assert_eq!(rec.created_at, 1_000_000);
    }

    /// A users row, then a membership in each of `orgs`.
    async fn member_of(email: &str, orgs: &[&str]) {
        use super::super::entity::users as user_entity;
        user_entity::ActiveModel {
            id: Set(ider::ksuid()),
            email: Set(email.to_string()),
            first_name: Set(String::new()),
            last_name: Set(String::new()),
            password: Set(String::new()),
            salt: Set(String::new()),
            is_root: Set(false),
            password_ext: Set(None),
            user_type: Set(UserType::Internal.into()),
            created_at: Set(0),
            updated_at: Set(0),
            must_reset_password: Set(false),
            password_reset_reason: Set(None),
            flagged_at: Set(None),
            password_updated_at: Set(None),
        }
        .insert(get_orm_client_rw().await)
        .await
        .unwrap();
        for org in orgs {
            add(org, email, UserRole::Admin, &ider::ksuid(), None)
                .await
                .unwrap();
        }
        let auth = crate::table::user_auth_state::insert_first_failure(email, 1).await;
        assert!(auth.unwrap());
    }

    async fn user_rows(email: &str) -> (bool, bool) {
        let user = crate::table::users::get(email).await.is_ok();
        let auth = crate::table::user_auth_state::get(email).await.unwrap();
        (user, auth.is_some())
    }

    #[tokio::test]
    async fn an_add_cuts_off_older_grants_and_a_repeated_add_keeps_them() {
        async fn cut_off(org: &str, email: &str) -> i64 {
            let policy = crate::mcp_oauth::policy::org_policy(org).await.unwrap();
            policy.cut_off(email)
        }

        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_add_cut");
        crate::table::organizations::add(&org, &org, OrganizationType::Custom)
            .await
            .unwrap();
        let email = format!("{org}_m@example.com");
        let adding_at = config::utils::time::now_micros();
        member_of(&email, &[&org]).await;
        let added = cut_off(&org, &email).await;
        assert!(added >= adding_at, "{added} < {adding_at}");
        // the membership exists, so the insert fails before the cut-off and nothing moves
        add(&org, &email, UserRole::Admin, "", None).await.unwrap();
        assert_eq!(cut_off(&org, &email).await, added);
    }

    #[tokio::test]
    async fn test_removing_listed_members_keeps_a_later_member_and_users_in_another_org() {
        fn any(email: &str) -> ListedMember<'_> {
            ListedMember {
                email,
                account_id: None,
            }
        }

        if !crate::table::testing::meta_store().await {
            return;
        }
        let org = crate::table::testing::unique("t_rm_all");
        let other = format!("{org}_other");
        for org in [&org, &other] {
            crate::table::organizations::add(org, org, OrganizationType::Custom)
                .await
                .unwrap();
        }
        let (shared, sole) = (
            format!("{org}_shared@example.com"),
            format!("{org}_sole@example.com"),
        );
        let (late, replaced) = (
            format!("{org}_late@example.com"),
            format!("{org}_replaced@example.com"),
        );
        member_of(&shared, &[&org, &other]).await;
        member_of(&sole, &[&org]).await;
        member_of(&replaced, &[&org]).await;
        let listed = remove_listed_members(&org, &[], LeftMembers::Skip)
            .await
            .unwrap();
        assert!(listed.removed.is_empty());
        member_of(&late, &[&org]).await;
        let row = crate::table::users::find_row_primary(&sole).await.unwrap();
        let sole_id = row.unwrap().id;
        let mut members: Vec<ListedMember> = vec![any(&shared)];
        members.push(ListedMember {
            email: &sole,
            account_id: Some(&sole_id),
        });
        members.push(ListedMember {
            email: &replaced,
            account_id: Some("an-earlier-row"),
        });

        let removal = remove_listed_members(&org, &members, LeftMembers::After(None))
            .await
            .unwrap();
        let mut removed: Vec<(String, bool)> = removal
            .removed
            .into_iter()
            .map(|member| (member.email, member.user_removed))
            .collect();
        removed.sort();
        let shared_rows = user_rows(&shared).await;
        let sole_rows = user_rows(&sole).await;
        let replaced_rows = user_rows(&replaced).await;
        let mut left: Vec<String> = removal.left.iter().map(|m| m.email.clone()).collect();
        left.sort();
        let next =
            remove_listed_members(&org, &[], LeftMembers::After(Some(&removal.left[0].email)))
                .await
                .unwrap();
        let rest: Vec<ListedMember> = left.iter().map(|email| any(email)).collect();
        let after = remove_listed_members(&org, &rest, LeftMembers::After(None))
            .await
            .unwrap();
        remove_listed_members(&other, &[any(&shared)], LeftMembers::Skip)
            .await
            .unwrap();
        for org in [&org, &other] {
            crate::table::organizations::remove(org).await.unwrap();
        }

        assert_eq!(removed, [(shared.clone(), false), (sole.clone(), true)]);
        let mut expected = vec![late, replaced];
        expected.sort();
        assert_eq!(
            left, expected,
            "a member that joined after the listing stays, and one whose row is not the listed one"
        );
        assert_eq!(replaced_rows, (true, true), "a replaced row keeps its user");
        assert_eq!(
            next.left,
            removal.left[1..],
            "a page starts after its cursor"
        );
        assert!(after.left.is_empty());
        assert_eq!(shared_rows, (true, true));
        assert_eq!(sole_rows, (false, false));
    }
}
