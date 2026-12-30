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

//! Creates the threat-intel feeds table and the feed store of their indicators (design 28).

use sea_orm_migration::prelude::*;

const FEED_NAME_INDEX: &str = "security_intel_feeds_org_name_idx";
const ACTIVE_INDEX: &str = "security_intel_indicators_org_status_idx";
const VALUE_INDEX: &str = "security_intel_indicators_org_value_idx";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager.create_table(feeds_table()).await?;
        manager.create_index(feed_name_index()).await?;
        manager.create_table(indicators_table()).await?;
        manager.create_index(active_index()).await?;
        manager.create_index(value_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(
                Table::drop()
                    .table(SecurityIntelIndicators::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await?;
        manager
            .drop_table(
                Table::drop()
                    .table(SecurityIntelFeeds::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden)]
enum SecurityIntelFeeds {
    Table,
    Id,
    OrgId,
    Name,
    Kind,
    Url,
    Collection,
    AuthHeader,
    AuthValue,
    CadenceMinutes,
    JitterMinutes,
    Enabled,
    Confidence,
    Severity,
    Tlp,
    Cursor,
    LastFullSyncAt,
    Health,
    Failures,
    ContentChangedAt,
    CreatedBy,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum SecurityIntelIndicators {
    Table,
    OrgId,
    FeedId,
    ValueKey,
    Kind,
    Value,
    Status,
    FirstSeen,
    LastSeen,
    ValidUntil,
    Revoked,
    Confidence,
    Severity,
    Tlp,
    Tags,
    SourceRef,
    ExpiredAt,
    UpdatedAt,
}

fn feeds_table() -> TableCreateStatement {
    use SecurityIntelFeeds as F;
    Table::create()
        .table(F::Table)
        .if_not_exists()
        .col(
            ColumnDef::new(F::Id)
                .string_len(64)
                .not_null()
                .primary_key(),
        )
        .col(ColumnDef::new(F::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(F::Name).string_len(256).not_null())
        .col(ColumnDef::new(F::Kind).string_len(32).not_null())
        .col(ColumnDef::new(F::Url).text().not_null())
        .col(ColumnDef::new(F::Collection).string_len(512).null())
        .col(ColumnDef::new(F::AuthHeader).string_len(128).null())
        .col(ColumnDef::new(F::AuthValue).text().null())
        .col(ColumnDef::new(F::CadenceMinutes).integer().not_null())
        .col(ColumnDef::new(F::JitterMinutes).integer().not_null())
        .col(ColumnDef::new(F::Enabled).boolean().not_null())
        .col(ColumnDef::new(F::Confidence).small_integer().not_null())
        .col(ColumnDef::new(F::Severity).string_len(16).not_null())
        .col(ColumnDef::new(F::Tlp).string_len(16).not_null())
        .col(ColumnDef::new(F::Cursor).text().null())
        .col(ColumnDef::new(F::LastFullSyncAt).big_integer().null())
        .col(ColumnDef::new(F::Health).text().null())
        .col(ColumnDef::new(F::Failures).integer().not_null().default(0))
        .col(ColumnDef::new(F::ContentChangedAt).big_integer().null())
        .col(ColumnDef::new(F::CreatedBy).string_len(256).not_null())
        .col(ColumnDef::new(F::CreatedAt).big_integer().not_null())
        .col(ColumnDef::new(F::UpdatedAt).big_integer().not_null())
        .to_owned()
}

/// Names are unique per org, so a name conflict is a constraint, not a race.
fn feed_name_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .unique()
        .name(FEED_NAME_INDEX)
        .table(SecurityIntelFeeds::Table)
        .col(SecurityIntelFeeds::OrgId)
        .col(SecurityIntelFeeds::Name)
        .to_owned()
}

fn indicators_table() -> TableCreateStatement {
    use SecurityIntelIndicators as I;
    Table::create()
        .table(I::Table)
        .if_not_exists()
        .col(ColumnDef::new(I::OrgId).string_len(256).not_null())
        .col(ColumnDef::new(I::FeedId).string_len(64).not_null())
        .col(ColumnDef::new(I::ValueKey).string_len(64).not_null())
        .col(ColumnDef::new(I::Kind).string_len(16).not_null())
        .col(ColumnDef::new(I::Value).text().not_null())
        .col(ColumnDef::new(I::Status).string_len(16).not_null())
        .col(ColumnDef::new(I::FirstSeen).big_integer().not_null())
        .col(ColumnDef::new(I::LastSeen).big_integer().not_null())
        .col(ColumnDef::new(I::ValidUntil).big_integer().null())
        .col(ColumnDef::new(I::Revoked).boolean().not_null())
        .col(ColumnDef::new(I::Confidence).small_integer().not_null())
        .col(ColumnDef::new(I::Severity).string_len(16).not_null())
        .col(ColumnDef::new(I::Tlp).string_len(16).not_null())
        .col(ColumnDef::new(I::Tags).text().not_null())
        .col(ColumnDef::new(I::SourceRef).string_len(512).null())
        .col(ColumnDef::new(I::ExpiredAt).big_integer().null())
        .col(ColumnDef::new(I::UpdatedAt).big_integer().not_null())
        .primary_key(
            Index::create()
                .name("pk_security_intel_indicators")
                .col(I::OrgId)
                .col(I::FeedId)
                .col(I::ValueKey),
        )
        .to_owned()
}

/// The matcher snapshot pages through active rows in key order without reading expired ones.
fn active_index() -> IndexCreateStatement {
    use SecurityIntelIndicators as I;
    Index::create()
        .if_not_exists()
        .name(ACTIVE_INDEX)
        .table(I::Table)
        .col(I::OrgId)
        .col(I::Status)
        .col(I::FeedId)
        .col(I::ValueKey)
        .to_owned()
}

/// A read-time lookup of one value across every feed of the org.
fn value_index() -> IndexCreateStatement {
    use SecurityIntelIndicators as I;
    Index::create()
        .if_not_exists()
        .name(VALUE_INDEX)
        .table(I::Table)
        .col(I::OrgId)
        .col(I::ValueKey)
        .to_owned()
}

#[cfg(test)]
mod tests {
    use sea_orm::Database;

    use super::*;

    #[tokio::test]
    async fn up_is_idempotent_and_down_drops_both_tables() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let manager = SchemaManager::new(&db);
        Migration.up(&manager).await.unwrap();
        Migration.up(&manager).await.unwrap();
        for (table, index) in [
            ("security_intel_feeds", FEED_NAME_INDEX),
            ("security_intel_indicators", ACTIVE_INDEX),
            ("security_intel_indicators", VALUE_INDEX),
        ] {
            assert!(manager.has_index(table, index).await.unwrap(), "{index}");
        }
        Migration.down(&manager).await.unwrap();
        assert!(!manager.has_table("security_intel_feeds").await.unwrap());
        assert!(
            !manager
                .has_table("security_intel_indicators")
                .await
                .unwrap()
        );
    }
}
