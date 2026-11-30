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

//! External alert source integrations.
//!
//! `o2iat_` prefixed tokens identify an org's configured alert-source
//! integration (e.g. an "auto" default catch-all, or a named source) used by
//! the incident events ingestion endpoint. `incident_integration_senders`
//! tracks distinct upstream senders observed per integration for visibility.

use std::collections::HashMap;

use config::meta::alerts::change_events::CHANGE_EVENTS_SOURCE_TYPE;
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set, SqlErr, TransactionTrait,
    sea_query::{Expr, Query},
};

use super::{
    entity::{
        incident_integration_senders::{
            ActiveModel as SenderActiveModel, Column as SenderColumn, Entity as SenderEntity,
            Model as SenderModel,
        },
        incident_integrations::{ActiveModel, Column, Entity, Model},
    },
    slack_shared::db_err,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

pub const INCIDENT_INTEGRATION_TOKEN_PREFIX: &str = "o2iat_";

/// Name of the org's get-or-create default catch-all integration.
pub const DEFAULT_INTEGRATION_NAME: &str = "default";

#[derive(Debug, Clone)]
pub struct IncidentIntegrationRecord {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub source_type: String,
    pub token: String,
    pub enabled: bool,
    pub config: serde_json::Value,
    /// Notification destinations used when this source's alerts create or
    /// join an incident. `None`/empty means "use the org default" — see
    /// `collect_incident_destinations` in `src/core/src/alerts/incidents.rs`,
    /// which has no fallback beyond what's passed in as `base_destinations`.
    pub destinations: Vec<String>,
    /// The on-call team this source's new incidents page, overriding routing.
    pub oncall_team: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Model> for IncidentIntegrationRecord {
    fn from(m: Model) -> Self {
        let config: serde_json::Value =
            serde_json::from_str(&m.config).unwrap_or_else(|_| serde_json::json!({}));
        // Rows created before the typed `destinations` column existed have
        // their destinations inside `config["destinations"]` — fall back to
        // that so pre-existing integrations don't silently lose their
        // notification targets on first read after the migration.
        let destinations = m
            .destinations
            .as_deref()
            .and_then(|s| serde_json::from_str::<Vec<String>>(s).ok())
            .filter(|d: &Vec<String>| !d.is_empty())
            .or_else(|| {
                config["destinations"].as_array().map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
            })
            .unwrap_or_default();
        Self {
            id: m.id,
            org_id: m.org_id,
            name: m.name,
            source_type: m.source_type,
            token: m.token,
            enabled: m.enabled,
            config,
            destinations,
            oncall_team: m.oncall_team,
            created_by: m.created_by,
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

#[derive(Debug, Clone)]
pub struct SenderRecord {
    pub integration_id: String,
    pub detected_source: String,
    pub sender_label: Option<String>,
    pub first_received_at: i64,
    pub last_received_at: i64,
    pub accepted_count: i64,
    pub rejected_count: i64,
    pub resolved_seen: bool,
}

impl From<SenderModel> for SenderRecord {
    fn from(m: SenderModel) -> Self {
        Self {
            integration_id: m.integration_id,
            detected_source: m.detected_source,
            sender_label: m.sender_label,
            first_received_at: m.first_received_at,
            last_received_at: m.last_received_at,
            accepted_count: m.accepted_count,
            rejected_count: m.rejected_count,
            resolved_seen: m.resolved_seen,
        }
    }
}

pub fn generate_token() -> String {
    format!(
        "{}{}",
        INCIDENT_INTEGRATION_TOKEN_PREFIX,
        config::utils::rand::generate_random_string(32)
    )
}

/// Insert a new integration row; a taken `(org_id, name)` fails with `DbError::UniqueViolation`.
pub async fn add(record: &IncidentIntegrationRecord) -> Result<(), errors::Error> {
    add_with(get_orm_client_rw().await, record).await
}

/// Find an enabled integration by token value (global — no org_id filter). The
/// events ingestion handler uses this to authenticate the token.
pub async fn find_by_token(
    token: &str,
) -> Result<Option<IncidentIntegrationRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find()
        .filter(Column::Token.eq(token))
        .filter(Column::Enabled.eq(true))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(record.map(IncidentIntegrationRecord::from))
}

/// List all integrations for an org (enabled + disabled).
pub async fn list_by_org(org_id: &str) -> Result<Vec<IncidentIntegrationRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(records
        .into_iter()
        .map(IncidentIntegrationRecord::from)
        .collect())
}

pub async fn change_event_creators<'a>(
    org_id: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> Result<HashMap<String, String>, Error> {
    let creators = Entity::find()
        .select_only()
        .columns([Column::Id, Column::CreatedBy])
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SourceType.eq(CHANGE_EVENTS_SOURCE_TYPE))
        .filter(Column::Id.is_in(ids.into_iter().map(str::to_owned)))
        .into_tuple::<(String, String)>()
        .all(get_orm_client_rw().await)
        .await
        .map_err(db_err)?;
    Ok(creators.into_iter().collect())
}

/// Get-or-create the org's `auto` default integration named `"default"`.
pub async fn ensure_default_for_org(
    org_id: &str,
    created_by: &str,
) -> Result<IncidentIntegrationRecord, errors::Error> {
    let client = get_orm_client_ro().await;
    let existing = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Name.eq(DEFAULT_INTEGRATION_NAME))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    if let Some(m) = existing {
        return Ok(IncidentIntegrationRecord::from(m));
    }

    let now = chrono::Utc::now().timestamp_micros();
    let record = IncidentIntegrationRecord {
        id: config::ider::uuid(),
        org_id: org_id.to_owned(),
        name: DEFAULT_INTEGRATION_NAME.to_owned(),
        source_type: "auto".to_owned(),
        token: generate_token(),
        enabled: true,
        config: serde_json::json!({}),
        destinations: Vec::new(),
        oncall_team: None,
        created_by: created_by.to_owned(),
        created_at: now,
        updated_at: now,
    };
    match add(&record).await {
        Ok(_) => Ok(record),
        Err(_) => {
            // Concurrent create raced us — re-fetch and return the winner.
            let client = get_orm_client_ro().await;
            let winner = Entity::find()
                .filter(Column::OrgId.eq(org_id))
                .filter(Column::Name.eq(DEFAULT_INTEGRATION_NAME))
                .one(client)
                .await
                .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
                .ok_or_else(|| {
                    Error::DbError(DbError::SeaORMError(
                        "failed to create or find default incident integration".to_string(),
                    ))
                })?;
            Ok(IncidentIntegrationRecord::from(winner))
        }
    }
}

/// Enable or disable an integration by `(org_id, id)`.
pub async fn set_enabled(org_id: &str, id: &str, enabled: bool) -> Result<(), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let client = get_orm_client_rw().await;
    Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(enabled))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// Updates the given fields in one write; `None` keeps a field, `Some(&[])` and `Some(None)` clear
/// destinations and team.
pub async fn update(
    org_id: &str,
    id: &str,
    name: Option<&str>,
    destinations: Option<&[String]>,
    oncall_team: Option<Option<&str>>,
) -> Result<(), errors::Error> {
    let conn = get_orm_client_rw().await;
    update_with(conn, org_id, id, name, destinations, oncall_team).await
}

/// Rotate an integration's token to a new random value, returning it.
pub async fn rotate_token(org_id: &str, id: &str) -> Result<String, errors::Error> {
    let new_token = generate_token();
    let now = chrono::Utc::now().timestamp_micros();
    let client = get_orm_client_rw().await;
    Entity::update_many()
        .col_expr(Column::Token, Expr::value(new_token.clone()))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(new_token)
}

/// Parameters for [`touch_sender`] — bundled to keep the function's arg count
/// reasonable now that sender rows also carry a derived label.
#[derive(Debug, Clone, Copy)]
pub struct TouchSenderParams<'a> {
    pub integration_id: &'a str,
    pub detected_source: &'a str,
    pub sender_label: Option<&'a str>,
    pub now: i64,
    pub accepted: u32,
    pub rejected: u32,
    pub saw_resolved: bool,
}

/// Upsert an observed sender row for an integration: increments counters, sets
/// `last_received_at`, and ORs `resolved_seen`.
pub async fn touch_sender(params: TouchSenderParams<'_>) -> Result<(), errors::Error> {
    let TouchSenderParams {
        integration_id,
        detected_source,
        sender_label,
        now,
        accepted,
        rejected,
        saw_resolved,
    } = params;

    let client = get_orm_client_rw().await;
    let mut existing_query = SenderEntity::find()
        .filter(SenderColumn::IntegrationId.eq(integration_id))
        .filter(SenderColumn::DetectedSource.eq(detected_source));
    existing_query = match sender_label {
        Some(label) => existing_query.filter(SenderColumn::SenderLabel.eq(label)),
        None => existing_query.filter(SenderColumn::SenderLabel.is_null()),
    };
    let existing = existing_query
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    if let Some(existing) = existing {
        return update_sender(
            client,
            params.with_saw_resolved(saw_resolved || existing.resolved_seen),
        )
        .await;
    }

    let model = SenderActiveModel {
        id: Set(config::ider::uuid()),
        integration_id: Set(integration_id.to_owned()),
        detected_source: Set(detected_source.to_owned()),
        sender_label: Set(sender_label.map(|s| s.to_owned())),
        first_received_at: Set(now),
        last_received_at: Set(now),
        accepted_count: Set(accepted as i64),
        rejected_count: Set(rejected as i64),
        resolved_seen: Set(saw_resolved),
    };
    match SenderEntity::insert(model).exec(client).await {
        Ok(_) => Ok(()),
        Err(e) => match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => {
                // Concurrent insert raced us — fall back to the update path.
                update_sender(client, params).await
            }
            _ => Err(Error::DbError(DbError::SeaORMError(e.to_string()))),
        },
    }
}

impl<'a> TouchSenderParams<'a> {
    fn with_saw_resolved(self, saw_resolved: bool) -> Self {
        Self {
            saw_resolved,
            ..self
        }
    }
}

async fn update_sender(
    client: &sea_orm::DatabaseConnection,
    params: TouchSenderParams<'_>,
) -> Result<(), errors::Error> {
    let TouchSenderParams {
        integration_id,
        detected_source,
        sender_label,
        now,
        accepted,
        rejected,
        saw_resolved: resolved_seen,
    } = params;

    let mut query = SenderEntity::update_many()
        .col_expr(
            SenderColumn::AcceptedCount,
            Expr::col(SenderColumn::AcceptedCount).add(accepted as i64),
        )
        .col_expr(
            SenderColumn::RejectedCount,
            Expr::col(SenderColumn::RejectedCount).add(rejected as i64),
        )
        .col_expr(SenderColumn::LastReceivedAt, Expr::value(now))
        .col_expr(SenderColumn::ResolvedSeen, Expr::value(resolved_seen))
        .filter(SenderColumn::IntegrationId.eq(integration_id))
        .filter(SenderColumn::DetectedSource.eq(detected_source));
    query = match sender_label {
        Some(label) => query.filter(SenderColumn::SenderLabel.eq(label)),
        None => query.filter(SenderColumn::SenderLabel.is_null()),
    };
    query
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// Delete an integration and its companion sender rows. There is no FK/cascade
/// on `incident_integration_senders` or `external_alerts.integration_id`, so
/// sender rows are removed manually here; `external_alerts` history rows are
/// deliberately left in place (audit trail — they retain their own org/data
/// and don't block re-listing).
///
/// Returns `Ok(false)` if no matching row was found (already deleted / wrong
/// org), `Ok(true)` on success.
pub async fn delete(org_id: &str, id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;

    let existing = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let Some(existing) = existing else {
        return Ok(false);
    };

    SenderEntity::delete_many()
        .filter(SenderColumn::IntegrationId.eq(id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(existing.id))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(true)
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    delete_by_org_with(get_orm_client_rw().await, org_id).await
}

/// Names of every integration in the org that pages `team_id`, enabled or not, sorted.
pub async fn list_names_by_oncall_team<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    team_id: &str,
) -> Result<Vec<String>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::Name)
        .filter(Column::OrgId.eq(org))
        .filter(Column::OncallTeam.eq(team_id))
        .order_by_asc(Column::Name)
        .into_tuple::<String>()
        .all(conn)
        .await?)
}

/// List all observed senders for an integration.
pub async fn list_senders(integration_id: &str) -> Result<Vec<SenderRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let records = SenderEntity::find()
        .filter(SenderColumn::IntegrationId.eq(integration_id))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(records.into_iter().map(SenderRecord::from).collect())
}

async fn add_with<C: ConnectionTrait>(
    conn: &C,
    record: &IncidentIntegrationRecord,
) -> Result<(), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let model = ActiveModel {
        id: Set(record.id.clone()),
        org_id: Set(record.org_id.clone()),
        name: Set(record.name.clone()),
        source_type: Set(record.source_type.clone()),
        token: Set(record.token.clone()),
        enabled: Set(record.enabled),
        config: Set(record.config.to_string()),
        destinations: Set(if record.destinations.is_empty() {
            None
        } else {
            serde_json::to_string(&record.destinations).ok()
        }),
        oncall_team: Set(record.oncall_team.clone()),
        created_by: Set(record.created_by.clone()),
        created_at: Set(now),
        updated_at: Set(now),
    };
    Entity::insert(model).exec(conn).await.map_err(db_err)?;
    Ok(())
}

async fn update_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    name: Option<&str>,
    destinations: Option<&[String]>,
    oncall_team: Option<Option<&str>>,
) -> Result<(), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let mut q = Entity::update_many().col_expr(Column::UpdatedAt, Expr::value(now));
    if let Some(name) = name {
        q = q.col_expr(Column::Name, Expr::value(name));
    }
    if let Some(destinations) = destinations {
        let encoded = if destinations.is_empty() {
            None
        } else {
            Some(serde_json::to_string(destinations).map_err(|e| {
                Error::DbError(DbError::SeaORMError(format!(
                    "failed to encode destinations: {e}"
                )))
            })?)
        };
        q = q.col_expr(Column::Destinations, Expr::value(encoded));
    }
    if let Some(oncall_team) = oncall_team {
        q = q.col_expr(Column::OncallTeam, Expr::value(oncall_team));
    }
    q.filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(())
}

async fn delete_by_org_with(
    client: &DatabaseConnection,
    org_id: &str,
) -> Result<(), errors::Error> {
    let txn = client.begin().await?;
    let integration_ids = Query::select()
        .column(Column::Id)
        .from(Entity)
        .and_where(Column::OrgId.eq(org_id))
        .to_owned();
    SenderEntity::delete_many()
        .filter(SenderColumn::IntegrationId.in_subquery(integration_ids))
        .exec(&txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(&txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    txn.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, Schema, Statement};

    use super::*;

    async fn integration_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();
        db.execute(backend.build(&schema.create_table_from_entity(SenderEntity)))
            .await
            .unwrap();
        for org in ["deleted", "live"] {
            Entity::insert(ActiveModel {
                id: Set(org.to_string()),
                org_id: Set(org.to_string()),
                name: Set("default".to_string()),
                source_type: Set("auto".to_string()),
                token: Set(format!("o2iat_{org}")),
                enabled: Set(true),
                config: Set("{}".to_string()),
                destinations: Set(None),
                oncall_team: Set(None),
                created_by: Set("owner".to_string()),
                created_at: Set(1),
                updated_at: Set(1),
            })
            .exec(&db)
            .await
            .unwrap();
            SenderEntity::insert(SenderActiveModel {
                id: Set(org.to_string()),
                integration_id: Set(org.to_string()),
                detected_source: Set("auto".to_string()),
                sender_label: Set(None),
                first_received_at: Set(1),
                last_received_at: Set(1),
                accepted_count: Set(0),
                rejected_count: Set(0),
                resolved_seen: Set(false),
            })
            .exec(&db)
            .await
            .unwrap();
        }
        db
    }

    #[tokio::test]
    async fn delete_by_org_removes_integrations_and_senders_for_exact_org() {
        let db = integration_db().await;
        delete_by_org_with(&db, "deleted").await.unwrap();
        delete_by_org_with(&db, "deleted").await.unwrap();
        let integrations = Entity::find().all(&db).await.unwrap();
        let senders = SenderEntity::find().all(&db).await.unwrap();
        assert_eq!(integrations.len(), 1);
        assert_eq!(integrations[0].org_id, "live");
        assert_eq!(senders.len(), 1);
        assert_eq!(senders[0].integration_id, "live");
    }

    #[tokio::test]
    async fn delete_by_org_rolls_back_sender_deletion_when_integration_delete_fails() {
        let db = integration_db().await;
        db.execute(Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER reject_integration_delete BEFORE DELETE ON incident_integrations \
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END"
                .to_string(),
        ))
        .await
        .unwrap();
        assert!(delete_by_org_with(&db, "deleted").await.is_err());
        assert!(
            Entity::find_by_id("deleted")
                .one(&db)
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            SenderEntity::find_by_id("deleted")
                .one(&db)
                .await
                .unwrap()
                .is_some()
        );
    }

    #[tokio::test]
    async fn a_name_taken_in_the_org_is_a_unique_violation_on_add_and_update() {
        let db = integration_db().await;
        db.execute_unprepared(
            "CREATE UNIQUE INDEX idx_incident_integrations_org_name \
             ON incident_integrations (org_id, name)",
        )
        .await
        .unwrap();
        let record = |id: &str, name: &str| IncidentIntegrationRecord {
            id: id.to_string(),
            org_id: "live".to_string(),
            name: name.to_string(),
            source_type: "auto".to_string(),
            token: generate_token(),
            enabled: true,
            config: serde_json::json!({}),
            destinations: Vec::new(),
            oncall_team: None,
            created_by: "owner".to_string(),
            created_at: 1,
            updated_at: 1,
        };

        let err = add_with(&db, &record("dup", "default")).await.unwrap_err();
        assert!(
            matches!(err, Error::DbError(DbError::UniqueViolation)),
            "{err}"
        );
        add_with(&db, &record("other", "other")).await.unwrap();

        let err = update_with(&db, "live", "other", Some("default"), None, None)
            .await
            .unwrap_err();
        assert!(
            matches!(err, Error::DbError(DbError::UniqueViolation)),
            "{err}"
        );
        update_with(&db, "deleted", "deleted", Some("other"), None, None)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn an_integrations_team_is_stored_kept_cleared_and_listed_by_team() {
        let db = integration_db().await;
        let record =
            |id: &str, org: &str, name: &str, team: Option<&str>| IncidentIntegrationRecord {
                id: id.to_string(),
                org_id: org.to_string(),
                name: name.to_string(),
                source_type: "grafana".to_string(),
                token: generate_token(),
                enabled: false,
                config: serde_json::json!({}),
                destinations: Vec::new(),
                oncall_team: team.map(str::to_string),
                created_by: "owner".to_string(),
                created_at: 1,
                updated_at: 1,
            };
        add_with(&db, &record("b", "live", "zeta", Some("sre")))
            .await
            .unwrap();
        add_with(&db, &record("a", "live", "alpha", Some("sre")))
            .await
            .unwrap();
        add_with(&db, &record("c", "live", "other", Some("web")))
            .await
            .unwrap();
        add_with(&db, &record("d", "deleted", "elsewhere", Some("sre")))
            .await
            .unwrap();
        let team_of = |id: &'static str| {
            let db = &db;
            async move {
                let m = Entity::find_by_id(id).one(db).await.unwrap().unwrap();
                IncidentIntegrationRecord::from(m).oncall_team
            }
        };
        assert_eq!(team_of("b").await.as_deref(), Some("sre"));
        assert_eq!(
            list_names_by_oncall_team(&db, "live", "sre").await.unwrap(),
            vec!["alpha", "zeta"]
        );

        update_with(&db, "live", "b", Some("renamed"), None, None)
            .await
            .unwrap();
        assert_eq!(
            team_of("b").await.as_deref(),
            Some("sre"),
            "absent keeps it"
        );
        update_with(&db, "live", "b", None, None, Some(Some("web")))
            .await
            .unwrap();
        assert_eq!(team_of("b").await.as_deref(), Some("web"));
        update_with(&db, "live", "b", None, None, Some(None))
            .await
            .unwrap();
        assert_eq!(team_of("b").await, None);
        assert_eq!(
            list_names_by_oncall_team(&db, "live", "sre").await.unwrap(),
            vec!["alpha"]
        );
        assert!(
            list_names_by_oncall_team(&db, "live", "nobody")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn test_generate_token_shape() {
        let t = generate_token();
        assert!(t.starts_with(INCIDENT_INTEGRATION_TOKEN_PREFIX));
        assert_eq!(t.len(), INCIDENT_INTEGRATION_TOKEN_PREFIX.len() + 32);
        assert_ne!(generate_token(), generate_token());
    }

    #[test]
    fn test_record_from_model_parses_config_json() {
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "default".into(),
            source_type: "auto".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: r#"{"destinations":["slack"]}"#.into(),
            destinations: None,
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert_eq!(r.config["destinations"][0], "slack");
    }

    #[test]
    fn test_record_from_model_bad_config_defaults_empty_object() {
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "default".into(),
            source_type: "auto".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: "not-json".into(),
            destinations: None,
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert!(r.config.is_object() && r.config.as_object().unwrap().is_empty());
    }

    #[test]
    fn test_record_from_model_parses_destinations_column() {
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "grafana-prod".into(),
            source_type: "grafana".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: "{}".into(),
            destinations: Some(r#"["sre-pages","email-oncall"]"#.into()),
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert_eq!(r.destinations, vec!["sre-pages", "email-oncall"]);
    }

    #[test]
    fn test_record_from_model_missing_destinations_is_empty() {
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "default".into(),
            source_type: "auto".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: "{}".into(),
            destinations: None,
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert!(r.destinations.is_empty());
    }

    #[test]
    fn test_record_from_model_falls_back_to_config_destinations_when_column_absent() {
        // Rows written before the typed `destinations` column existed (main's
        // shipped contract) have destinations inside `config["destinations"]`
        // and a NULL `destinations` column — must not read back as empty.
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "grafana-prod".into(),
            source_type: "grafana".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: r#"{"destinations":["sre-pages"]}"#.into(),
            destinations: None,
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert_eq!(r.destinations, vec!["sre-pages"]);
    }

    #[test]
    fn test_record_from_model_prefers_typed_column_over_config() {
        let m = super::super::entity::incident_integrations::Model {
            id: "i1".into(),
            org_id: "o1".into(),
            name: "grafana-prod".into(),
            source_type: "grafana".into(),
            token: "o2iat_x".into(),
            enabled: true,
            config: r#"{"destinations":["stale-config-value"]}"#.into(),
            destinations: Some(r#"["sre-pages"]"#.into()),
            oncall_team: None,
            created_by: "a@b.c".into(),
            created_at: 1,
            updated_at: 1,
        };
        let r = IncidentIntegrationRecord::from(m);
        assert_eq!(r.destinations, vec!["sre-pages"]);
    }
}
