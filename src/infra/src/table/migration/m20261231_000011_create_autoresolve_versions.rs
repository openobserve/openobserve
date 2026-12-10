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

//! Creates `autoresolve_versions`, writes version 1 of every saved AutoResolve from its row, and
//! adds the version number to the AutoResolve, its links and its runs.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

const AUTORESOLVE: &str = "autoresolve";
const TRIGGERS: &str = "autoresolve_triggers";
const RUNS: &str = "autoresolve_runs";
const FIRST: i32 = 1;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        let backend = conn.get_database_backend();
        conn.execute(backend.build(&versions_table())).await?;
        for (table, name, column) in added_columns() {
            // SQLite drops IF NOT EXISTS, so a retry must skip the column already added.
            if !manager.has_column(table, name).await? {
                manager.alter_table(column).await?;
            }
        }
        conn.execute(backend.build(&first_versions()?)).await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (table, name, _) in added_columns() {
            if manager.has_column(table, name).await? {
                manager
                    .alter_table(
                        Table::alter()
                            .table(Alias::new(table))
                            .drop_column(Alias::new(name))
                            .to_owned(),
                    )
                    .await?;
            }
        }
        manager
            .drop_table(
                Table::drop()
                    .table(AutoresolveVersions::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveVersions {
    Table,
    Org,
    AutoresolveId,
    N,
    Goal,
    ConnectionIds,
    ConnectionNames,
    SavedBy,
    SavedAtUs,
}

#[derive(DeriveIden, Clone, Copy)]
enum Autoresolve {
    Table,
    Id,
    Org,
    Goal,
    ConnectionIds,
    ConnectionNames,
    CreatedBy,
    UpdatedAtUs,
    VersionN,
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveTriggers {
    Table,
    VersionN,
    VersionMovedBy,
    VersionMovedAtUs,
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveRuns {
    Table,
    VersionN,
}

/// The primary key is the unique `(org, autoresolve_id, n)`: a version is never written twice.
fn versions_table() -> TableCreateStatement {
    use AutoresolveVersions as T;
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(ColumnDef::new(T::Org).string_len(256).not_null())
        .col(ColumnDef::new(T::AutoresolveId).string_len(27).not_null())
        .col(ColumnDef::new(T::N).integer().not_null())
        .col(ColumnDef::new(T::Goal).text().not_null())
        .col(ColumnDef::new(T::ConnectionIds).text().not_null())
        .col(ColumnDef::new(T::ConnectionNames).text().not_null())
        .col(ColumnDef::new(T::SavedBy).string_len(256).not_null())
        .col(ColumnDef::new(T::SavedAtUs).big_integer().not_null())
        .primary_key(
            Index::create()
                .name("pk_autoresolve_versions")
                .col(T::Org)
                .col(T::AutoresolveId)
                .col(T::N),
        )
        .to_owned()
}

/// Each added column as its table, its name and the statement that adds it; rows that exist
/// are on version 1, and runs started before have none.
fn added_columns() -> [(&'static str, &'static str, TableAlterStatement); 5] {
    let first = |mut col: ColumnDef| col.integer().not_null().default(FIRST).to_owned();
    let add = |table: DynIden, column: &mut ColumnDef| {
        Table::alter().table(table).add_column(column).to_owned()
    };
    let (flows, links, runs) = (
        Autoresolve::Table.into_iden(),
        AutoresolveTriggers::Table.into_iden(),
        AutoresolveRuns::Table.into_iden(),
    );
    [
        (
            AUTORESOLVE,
            "version_n",
            add(flows, &mut first(ColumnDef::new(Autoresolve::VersionN))),
        ),
        (
            TRIGGERS,
            "version_n",
            add(
                links.clone(),
                &mut first(ColumnDef::new(AutoresolveTriggers::VersionN)),
            ),
        ),
        (
            TRIGGERS,
            "version_moved_by",
            add(
                links.clone(),
                ColumnDef::new(AutoresolveTriggers::VersionMovedBy)
                    .string_len(256)
                    .null(),
            ),
        ),
        (
            TRIGGERS,
            "version_moved_at_us",
            add(
                links,
                ColumnDef::new(AutoresolveTriggers::VersionMovedAtUs)
                    .big_integer()
                    .null(),
            ),
        ),
        (
            RUNS,
            "version_n",
            add(
                runs,
                ColumnDef::new(AutoresolveRuns::VersionN).integer().null(),
            ),
        ),
    ]
}

/// Version 1 of each AutoResolve as its row holds it; a retry skips the ones it wrote.
fn first_versions() -> Result<InsertStatement, DbErr> {
    use Autoresolve as A;
    use AutoresolveVersions as V;
    let written = Query::select()
        .expr(Expr::val(1))
        .from(V::Table)
        .and_where(Expr::col((V::Table, V::Org)).equals((A::Table, A::Org)))
        .and_where(Expr::col((V::Table, V::AutoresolveId)).equals((A::Table, A::Id)))
        .to_owned();
    let rows = Query::select()
        .column((A::Table, A::Org))
        .column((A::Table, A::Id))
        .expr(Expr::val(FIRST))
        .column((A::Table, A::Goal))
        .column((A::Table, A::ConnectionIds))
        .column((A::Table, A::ConnectionNames))
        .column((A::Table, A::CreatedBy))
        .column((A::Table, A::UpdatedAtUs))
        .from(A::Table)
        .and_where(Expr::exists(written).not())
        .to_owned();
    let mut insert = Query::insert();
    insert
        .into_table(V::Table)
        .columns([
            V::Org,
            V::AutoresolveId,
            V::N,
            V::Goal,
            V::ConnectionIds,
            V::ConnectionNames,
            V::SavedBy,
            V::SavedAtUs,
        ])
        .select_from(rows)
        .map_err(|e| DbErr::Custom(e.to_string()))?;
    Ok(insert)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, EntityTrait, Statement};

    use super::*;
    use crate::table::{
        entity::{autoresolve_triggers::Entity as Links, autoresolve_versions::Entity as Versions},
        migration::{autoresolve_migration_for_test, autoresolve_triggers_migration_for_test},
    };

    #[tokio::test]
    async fn every_autoresolve_gets_version_one_and_its_links_pin_it() {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let manager = SchemaManager::new(&db);
        autoresolve_migration_for_test().up(&manager).await.unwrap();
        let old = "INSERT INTO autoresolve (id, org, region, name, goal, connection_ids, \
                   connection_names, trigger_kind, trigger_alert_id, trigger_enabled, \
                   trigger_approved_by, trigger_approved_at_us, created_by, created_at_us, \
                   updated_at_us) VALUES ('f1', 'acme', 'r1', 'flow', 'restart it', '[\"c1\"]', \
                   '{\"c1\":\"k8s\"}', 'alert', 'alert-1', 1, 'ada@example.com', 9, \
                   'ada@example.com', 7, 8)";
        let backend = db.get_database_backend();
        db.execute(Statement::from_string(backend, old))
            .await
            .unwrap();
        autoresolve_triggers_migration_for_test()
            .up(&manager)
            .await
            .unwrap();

        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();

        let versions = Versions::find().all(&db).await.unwrap();
        let [v] = versions.as_slice() else {
            panic!("one version: {versions:?}");
        };
        assert_eq!(
            (v.autoresolve_id.as_str(), v.n, v.goal.as_str()),
            ("f1", 1, "restart it")
        );
        assert_eq!(v.connection_ids, r#"["c1"]"#);
        assert_eq!(v.connection_names, r#"{"c1":"k8s"}"#);
        assert_eq!((v.saved_by.as_str(), v.saved_at_us), ("ada@example.com", 8));
        let links = Links::find().all(&db).await.unwrap();
        let [link] = links.as_slice() else {
            panic!("one link: {links:?}");
        };
        assert_eq!((link.version_n, &link.version_moved_by), (1, &None));

        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table("autoresolve_versions").await.unwrap());
        assert!(!manager.has_column(TRIGGERS, "version_n").await.unwrap());
    }
}
