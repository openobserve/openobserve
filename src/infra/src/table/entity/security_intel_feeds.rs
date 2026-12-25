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

//! `SeaORM` Entity for security_intel_feeds: one scheduled threat-intel source and its health.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, Eq, DeriveEntityModel)]
#[sea_orm(table_name = "security_intel_feeds")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub kind: String,
    #[sea_orm(column_type = "Text")]
    pub url: String,
    pub collection: Option<String>,
    pub auth_header: Option<String>,
    /// The secret reference text; a fetched value is never stored.
    #[sea_orm(column_type = "Text", nullable)]
    pub auth_value: Option<String>,
    pub cadence_minutes: i32,
    pub jitter_minutes: i32,
    pub enabled: bool,
    pub confidence: i16,
    pub severity: String,
    pub tlp: String,
    #[sea_orm(column_type = "Text", nullable)]
    pub cursor: Option<String>,
    pub last_full_sync_at: Option<i64>,
    #[sea_orm(column_type = "Text", nullable)]
    pub health: Option<String>,
    pub failures: i32,
    pub content_changed_at: Option<i64>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
