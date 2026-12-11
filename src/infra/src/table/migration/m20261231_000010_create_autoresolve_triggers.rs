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

//! Creates `autoresolve_triggers`, one row per alert a saved AutoResolve starts from, and copies
//! each AutoResolve's own trigger into its first link.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

pub(super) const TRIGGERS_LINK_IDX: &str = "autoresolve_triggers_org_autoresolve_kind_alert_idx";
pub(super) const TRIGGERS_ALERT_IDX: &str = "autoresolve_triggers_org_region_kind_alert_idx";
const PERSON: &str = "person";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        let backend = conn.get_database_backend();
        conn.execute(backend.build(&triggers_table())).await?;
        for index in indexes() {
            conn.execute(backend.build(&index)).await?;
        }
        conn.execute(backend.build(&copy_links()?)).await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(AutoresolveTriggers::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveTriggers {
    Table,
    Id,
    Org,
    Region,
    AutoresolveId,
    Kind,
    AlertId,
    Enabled,
    ApprovedBy,
    ApprovedAtUs,
    PausedBy,
    PausedAtUs,
    CreatedBy,
    CreatedAtUs,
    UpdatedAtUs,
}

#[derive(DeriveIden, Clone, Copy)]
enum Autoresolve {
    Table,
    Id,
    Org,
    Region,
    TriggerKind,
    TriggerAlertId,
    TriggerEnabled,
    TriggerApprovedBy,
    TriggerApprovedAtUs,
    CreatedBy,
    CreatedAtUs,
    UpdatedAtUs,
}

fn triggers_table() -> TableCreateStatement {
    use AutoresolveTriggers as T;
    let varchar = |col: T, len: u32| ColumnDef::new(col).string_len(len).not_null().to_owned();
    let bigint = |col: T| ColumnDef::new(col).big_integer().not_null().to_owned();
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(varchar(T::Id, 27).primary_key().to_owned())
        .col(varchar(T::Org, 256))
        .col(varchar(T::Region, 128))
        .col(varchar(T::AutoresolveId, 27))
        .col(varchar(T::Kind, 16))
        .col(varchar(T::AlertId, 256))
        .col(ColumnDef::new(T::Enabled).boolean().not_null())
        .col(ColumnDef::new(T::ApprovedBy).string_len(256).null())
        .col(ColumnDef::new(T::ApprovedAtUs).big_integer().null())
        .col(ColumnDef::new(T::PausedBy).string_len(256).null())
        .col(ColumnDef::new(T::PausedAtUs).big_integer().null())
        .col(varchar(T::CreatedBy, 256))
        .col(bigint(T::CreatedAtUs))
        .col(bigint(T::UpdatedAtUs))
        .to_owned()
}

fn indexes() -> [IndexCreateStatement; 2] {
    use AutoresolveTriggers as T;
    [
        Index::create()
            .if_not_exists()
            .name(TRIGGERS_LINK_IDX)
            .table(T::Table)
            .col(T::Org)
            .col(T::AutoresolveId)
            .col(T::Kind)
            .col(T::AlertId)
            .unique()
            .to_owned(),
        Index::create()
            .if_not_exists()
            .name(TRIGGERS_ALERT_IDX)
            .table(T::Table)
            .col(T::Org)
            .col(T::Region)
            .col(T::Kind)
            .col(T::AlertId)
            .to_owned(),
    ]
}

/// A row had one trigger, so its link takes the row's own id; a retry skips the links it made.
fn copy_links() -> Result<InsertStatement, DbErr> {
    use Autoresolve as A;
    use AutoresolveTriggers as T;
    let copied = Query::select()
        .expr(Expr::val(1))
        .from(T::Table)
        .and_where(Expr::col((T::Table, T::Id)).equals((A::Table, A::Id)))
        .to_owned();
    let linked = Query::select()
        .column((A::Table, A::Id))
        .column((A::Table, A::Org))
        .column((A::Table, A::Region))
        .column((A::Table, A::Id))
        .column((A::Table, A::TriggerKind))
        .column((A::Table, A::TriggerAlertId))
        .column((A::Table, A::TriggerEnabled))
        .column((A::Table, A::TriggerApprovedBy))
        .column((A::Table, A::TriggerApprovedAtUs))
        .column((A::Table, A::CreatedBy))
        .column((A::Table, A::CreatedAtUs))
        .column((A::Table, A::UpdatedAtUs))
        .from(A::Table)
        .and_where(Expr::col((A::Table, A::TriggerKind)).ne(PERSON))
        .and_where(Expr::col((A::Table, A::TriggerAlertId)).is_not_null())
        .and_where(Expr::exists(copied).not())
        .to_owned();
    let mut insert = Query::insert();
    insert
        .into_table(T::Table)
        .columns([
            T::Id,
            T::Org,
            T::Region,
            T::AutoresolveId,
            T::Kind,
            T::AlertId,
            T::Enabled,
            T::ApprovedBy,
            T::ApprovedAtUs,
            T::CreatedBy,
            T::CreatedAtUs,
            T::UpdatedAtUs,
        ])
        .select_from(linked)
        .map_err(|e| DbErr::Custom(e.to_string()))?;
    Ok(insert)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, EntityTrait, QueryOrder};

    use super::*;
    use crate::table::{
        autoresolve::{self, NewAutoResolve},
        entity::autoresolve_triggers::{Column, Entity as Links},
        migration::autoresolve_migration_for_test,
    };

    /// A row as the table held it before links: its trigger in its own columns.
    async fn old_row(
        conn: &impl ConnectionTrait,
        id: &str,
        kind: &str,
        on: bool,
        by: Option<&str>,
    ) {
        let flow = NewAutoResolve {
            id: id.into(),
            org: "acme".into(),
            region: "r1".into(),
            name: format!("flow {id}"),
            goal: "restart the stuck deploy".into(),
            connection_ids: r#"["c1"]"#.into(),
            connection_names: r#"{"c1":"k8s"}"#.into(),
            created_by: "ada@example.com".into(),
            from_run_id: None,
            now_us: 7,
        };
        autoresolve::insert_with(conn, flow).await.unwrap();
        let alert = (kind != PERSON).then_some("alert-1");
        let old = Query::update()
            .table(Autoresolve::Table)
            .value(Autoresolve::TriggerKind, kind)
            .value(Autoresolve::TriggerAlertId, alert)
            .value(Autoresolve::TriggerEnabled, on)
            .value(Autoresolve::TriggerApprovedBy, by)
            .value(Autoresolve::TriggerApprovedAtUs, by.map(|_| 9_i64))
            .and_where(Expr::col(Autoresolve::Id).eq(id))
            .to_owned();
        conn.execute(conn.get_database_backend().build(&old))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn each_triggered_row_becomes_one_link_with_its_switch_and_approver() {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let manager = SchemaManager::new(&db);
        autoresolve_migration_for_test().up(&manager).await.unwrap();
        old_row(&db, "on", "alert", true, Some("ada@example.com")).await;
        old_row(&db, "off", "incident", false, Some("bob@example.com")).await;
        old_row(&db, "paused", "alert", false, None).await;
        old_row(&db, "person", PERSON, false, None).await;

        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();

        let links = Links::find().order_by_asc(Column::Id).all(&db).await;
        let got: Vec<_> = links
            .unwrap()
            .into_iter()
            .map(|l| {
                assert_eq!((l.alert_id.as_str(), l.region.as_str()), ("alert-1", "r1"));
                assert_eq!(
                    (l.created_at_us, l.autoresolve_id.as_str()),
                    (7, l.id.as_str())
                );
                (
                    l.id.clone(),
                    l.kind,
                    l.enabled,
                    l.approved_by,
                    l.approved_at_us,
                )
            })
            .collect();
        let link = |id: &str, kind: &str, on: bool, by: Option<&str>| {
            let by = by.map(str::to_string);
            (
                id.to_string(),
                kind.to_string(),
                on,
                by.clone(),
                by.map(|_| 9),
            )
        };
        assert_eq!(
            got,
            [
                link("off", "incident", false, Some("bob@example.com")),
                link("on", "alert", true, Some("ada@example.com")),
                link("paused", "alert", false, None),
            ]
        );
    }
}
