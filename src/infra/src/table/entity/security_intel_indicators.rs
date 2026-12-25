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

//! `SeaORM` Entity for security_intel_indicators: one indicator of one feed, with its lifecycle.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, Eq, DeriveEntityModel)]
#[sea_orm(table_name = "security_intel_indicators")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub org_id: String,
    #[sea_orm(primary_key, auto_increment = false)]
    pub feed_id: String,
    /// SHA-256 hex of `kind:value`, so the key fits every meta store's index limit.
    #[sea_orm(primary_key, auto_increment = false)]
    pub value_key: String,
    pub kind: String,
    #[sea_orm(column_type = "Text")]
    pub value: String,
    pub status: String,
    pub first_seen: i64,
    pub last_seen: i64,
    pub valid_until: Option<i64>,
    pub revoked: bool,
    pub confidence: i16,
    pub severity: String,
    pub tlp: String,
    #[sea_orm(column_type = "Text")]
    pub tags: String,
    pub source_ref: Option<String>,
    pub expired_at: Option<i64>,
    pub updated_at: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
