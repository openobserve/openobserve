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

//! Per-org Telemetry Advisor config: one row per org, keyed by the org.

use config::utils::time::now_micros;
use sea_orm::{
    ActiveValue::Set,
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter,
    sea_query::{Expr, OnConflict},
};

use super::entity::advisor_configs::{ActiveModel, Column, Entity, Model};
use crate::errors::{DbError, Error};

pub const DEFAULT_FREQUENCY_MINUTES: i32 = 1440;
pub const DEFAULT_WINDOW_DAYS: i32 = 30;

/// A partial config write; `None` keeps the stored value, or the default on the org's first write.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ConfigPatch {
    pub enabled: Option<bool>,
    pub frequency_minutes: Option<i32>,
    pub window_days: Option<i32>,
}

pub async fn get<C: ConnectionTrait>(conn: &C, org: &str) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(org).one(conn).await?)
}

/// One `ON CONFLICT (org)` statement, so two nodes cannot race a read-then-write.
pub async fn patch_config<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    patch: ConfigPatch,
) -> Result<Model, Error> {
    write_config(conn, org, patch, now_micros()).await
}

/// Records the query history a run has read; a missing config is left missing.
pub async fn set_history<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    history_from: i64,
    history_to: i64,
) -> Result<(), Error> {
    Entity::update_many()
        .col_expr(Column::HistoryFrom, Expr::value(history_from))
        .col_expr(Column::HistoryTo, Expr::value(history_to))
        .filter(Column::Org.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), Error> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

async fn write_config<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    patch: ConfigPatch,
    now: i64,
) -> Result<Model, Error> {
    upsert_statement(org, &patch, now)
        .exec_without_returning(conn)
        .await?;
    get(conn, org).await?.ok_or_else(|| {
        Error::DbError(DbError::SeaORMError(
            "advisor config disappeared between its upsert and its read-back".to_string(),
        ))
    })
}

fn upsert_statement(org: &str, patch: &ConfigPatch, now: i64) -> sea_orm::Insert<ActiveModel> {
    let row = ActiveModel {
        org: Set(org.to_string()),
        enabled: Set(patch.enabled.unwrap_or(false)),
        frequency_minutes: Set(patch.frequency_minutes.unwrap_or(DEFAULT_FREQUENCY_MINUTES)),
        window_days: Set(patch.window_days.unwrap_or(DEFAULT_WINDOW_DAYS)),
        history_from: Set(None),
        history_to: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
    };
    // On conflict only what the patch set moves; created_at and the history bounds never do.
    let updated = [
        (patch.enabled.is_some(), Column::Enabled),
        (patch.frequency_minutes.is_some(), Column::FrequencyMinutes),
        (patch.window_days.is_some(), Column::WindowDays),
        (true, Column::UpdatedAt),
    ]
    .into_iter()
    .filter_map(|(set, column)| set.then_some(column));
    Entity::insert(row).on_conflict(
        OnConflict::column(Column::Org)
            .update_columns(updated)
            .to_owned(),
    )
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, PaginatorTrait};

    use super::*;
    use crate::table::migration::create_advisor_tables_for_test;

    const ORG: &str = "acme";
    const OTHER_ORG: &str = "globex";
    const NOW: i64 = 1_757_004_000_000_000;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_advisor_tables_for_test(&db).await.unwrap();
        db
    }

    fn full(enabled: bool, frequency_minutes: i32, window_days: i32) -> ConfigPatch {
        ConfigPatch {
            enabled: Some(enabled),
            frequency_minutes: Some(frequency_minutes),
            window_days: Some(window_days),
        }
    }

    #[tokio::test]
    async fn a_first_write_is_off_by_default_with_the_default_cadence_and_window() {
        let db = db().await;
        let row = patch_config(&db, ORG, ConfigPatch::default())
            .await
            .unwrap();
        assert!(!row.enabled);
        assert_eq!(
            (row.frequency_minutes, row.window_days),
            (DEFAULT_FREQUENCY_MINUTES, DEFAULT_WINDOW_DAYS)
        );
        assert_eq!((row.history_from, row.history_to), (None, None));
    }

    #[tokio::test]
    async fn a_patch_moves_only_the_fields_it_sets() {
        let cases = [
            (
                ConfigPatch {
                    enabled: Some(false),
                    ..Default::default()
                },
                (false, 360, 7),
            ),
            (
                ConfigPatch {
                    frequency_minutes: Some(720),
                    ..Default::default()
                },
                (true, 720, 7),
            ),
            (
                ConfigPatch {
                    window_days: Some(90),
                    ..Default::default()
                },
                (true, 360, 90),
            ),
            (ConfigPatch::default(), (true, 360, 7)),
        ];
        for (patch, expected) in cases {
            let db = db().await;
            patch_config(&db, ORG, full(true, 360, 7)).await.unwrap();
            let row = patch_config(&db, ORG, patch.clone()).await.unwrap();
            assert_eq!(
                (row.enabled, row.frequency_minutes, row.window_days),
                expected,
                "{patch:?}"
            );
            assert_eq!(Entity::find().count(&db).await.unwrap(), 1);
        }
    }

    #[tokio::test]
    async fn an_update_keeps_created_at_and_the_history_and_moves_updated_at() {
        let db = db().await;
        write_config(&db, ORG, full(true, 1440, 30), NOW)
            .await
            .unwrap();
        set_history(&db, ORG, NOW - 10, NOW - 5).await.unwrap();
        let row = write_config(&db, ORG, full(false, 1440, 30), NOW + 1)
            .await
            .unwrap();
        assert_eq!((row.created_at, row.updated_at), (NOW, NOW + 1));
        assert_eq!(
            (row.history_from, row.history_to),
            (Some(NOW - 10), Some(NOW - 5))
        );
    }

    #[tokio::test]
    async fn history_on_an_org_without_a_config_creates_nothing() {
        let db = db().await;
        set_history(&db, ORG, 1, 2).await.unwrap();
        assert!(get(&db, ORG).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn delete_by_org_removes_only_that_org() {
        let db = db().await;
        patch_config(&db, ORG, full(true, 1440, 30)).await.unwrap();
        let kept = patch_config(&db, OTHER_ORG, full(true, 1440, 30))
            .await
            .unwrap();
        delete_by_org(&db, ORG).await.unwrap();
        assert!(get(&db, ORG).await.unwrap().is_none());
        assert_eq!(get(&db, OTHER_ORG).await.unwrap(), Some(kept));
    }
}
