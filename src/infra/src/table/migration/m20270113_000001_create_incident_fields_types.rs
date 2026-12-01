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

use sea_orm_migration::{prelude::*, sea_orm::DbBackend};

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        if !manager
            .has_column("alert_incidents", "incident_type_id")
            .await?
        {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new("alert_incidents"))
                        .add_column(ColumnDef::new(Alias::new("incident_type_id")).string_len(27))
                        .to_owned(),
                )
                .await?;
        }
        manager.create_table(defs_table()).await?;
        manager.create_table(types_table()).await?;
        manager.create_table(values_table()).await?;
        manager
            .create_index(values_index(manager.get_database_backend()))
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for table in [
            "incident_field_values",
            "incident_field_defs",
            "incident_types",
        ] {
            manager
                .drop_table(
                    Table::drop()
                        .table(Alias::new(table))
                        .if_exists()
                        .to_owned(),
                )
                .await?;
        }
        if manager
            .has_column("alert_incidents", "incident_type_id")
            .await?
        {
            manager
                .alter_table(
                    Table::alter()
                        .table(Alias::new("alert_incidents"))
                        .drop_column(Alias::new("incident_type_id"))
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum IncidentFieldDefs {
    Table,
    Id,
    OrgId,
    Key,
    Label,
    Kind,
    Options,
    RequiredAt,
    ExportToStream,
    Position,
    ArchivedAt,
    CreatedBy,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum IncidentTypes {
    Table,
    Id,
    OrgId,
    Name,
    Description,
    RequiredAtDeclareIds,
    RequiredAtResolveIds,
    ReviewTemplateKey,
    IsDefault,
    ArchivedAt,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum IncidentFieldValues {
    Table,
    OrgId,
    IncidentId,
    FieldId,
    ValueText,
    ValueNum,
    UpdatedBy,
    UpdatedAt,
}

fn defs_table() -> TableCreateStatement {
    use IncidentFieldDefs as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(C::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(C::Key).string_len(64).not_null())
        .col(ColumnDef::new(C::Label).string_len(128).not_null())
        .col(ColumnDef::new(C::Kind).string_len(16).not_null())
        .col(ColumnDef::new(C::Options).text())
        .col(ColumnDef::new(C::RequiredAt).string_len(16).not_null())
        .col(ColumnDef::new(C::ExportToStream).boolean().not_null())
        .col(ColumnDef::new(C::Position).integer().not_null())
        .col(ColumnDef::new(C::ArchivedAt).big_integer())
        .col(ColumnDef::new(C::CreatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .index(Index::create().unique().col(C::OrgId).col(C::Key))
        .to_owned()
}

fn types_table() -> TableCreateStatement {
    use IncidentTypes as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(C::Id)
                .string_len(27)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(C::Name).string_len(64).not_null())
        .col(ColumnDef::new(C::Description).text())
        .col(ColumnDef::new(C::RequiredAtDeclareIds).text().not_null())
        .col(ColumnDef::new(C::RequiredAtResolveIds).text().not_null())
        .col(ColumnDef::new(C::ReviewTemplateKey).string_len(32))
        .col(ColumnDef::new(C::IsDefault).boolean().not_null())
        .col(ColumnDef::new(C::ArchivedAt).big_integer())
        .col(ColumnDef::new(C::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .index(Index::create().unique().col(C::OrgId).col(C::Name))
        .to_owned()
}

fn values_table() -> TableCreateStatement {
    use IncidentFieldValues as C;

    Table::create()
        .table(C::Table)
        .if_not_exists()
        .col(ColumnDef::new(C::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(C::IncidentId).string_len(27).not_null())
        .col(ColumnDef::new(C::FieldId).string_len(27).not_null())
        .col(ColumnDef::new(C::ValueText).text())
        .col(ColumnDef::new(C::ValueNum).double())
        .col(ColumnDef::new(C::UpdatedBy).string_len(256).not_null())
        .col(ColumnDef::new(C::UpdatedAt).big_integer().not_null())
        .primary_key(
            Index::create()
                .col(C::OrgId)
                .col(C::IncidentId)
                .col(C::FieldId),
        )
        .foreign_key(
            ForeignKey::create()
                .name("incident_field_values_incident_fk")
                .from(C::Table, C::IncidentId)
                .to(Alias::new("alert_incidents"), Alias::new("id"))
                .on_delete(ForeignKeyAction::Cascade),
        )
        .foreign_key(
            ForeignKey::create()
                .name("incident_field_values_def_fk")
                .from(C::Table, C::FieldId)
                .to(IncidentFieldDefs::Table, IncidentFieldDefs::Id)
                .on_delete(ForeignKeyAction::Cascade),
        )
        .to_owned()
}

fn values_index(backend: DbBackend) -> IndexCreateStatement {
    use IncidentFieldValues as C;

    let mut index = Index::create()
        .name("incident_field_values_org_field_text_idx")
        .if_not_exists()
        .table(C::Table)
        .col(C::OrgId)
        .col(C::FieldId)
        .col(C::ValueText)
        .to_owned();
    if backend == DbBackend::Postgres {
        // Unbounded links and option lists can exceed PostgreSQL's B-tree entry size.
        index.and_where(Expr::cust(
            r#"octet_length("org_id") + octet_length("field_id") + octet_length("value_text") <= 2400"#,
        ));
    }
    index
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_index_bounds_key_size_only_on_postgres() {
        let columns = r#"ON "incident_field_values" ("org_id", "field_id", "value_text")"#;
        let postgres = values_index(DbBackend::Postgres).to_string(PostgresQueryBuilder);
        let sqlite = values_index(DbBackend::Sqlite).to_string(SqliteQueryBuilder);
        assert!(postgres.contains(columns));
        assert!(postgres.contains(r#"octet_length("value_text") <= 2400"#));
        assert!(sqlite.ends_with(columns));
    }
}
