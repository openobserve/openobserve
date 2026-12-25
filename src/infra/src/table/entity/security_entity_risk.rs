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

//! `SeaORM` Entity for security_entity_risk: one row per entity with detection risk.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "security_entity_risk")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub org_id: String,
    #[sea_orm(primary_key, auto_increment = false)]
    pub entity_kind: String,
    /// The entity's canonical identity.
    #[sea_orm(primary_key, auto_increment = false)]
    pub identity: String,
    #[sea_orm(column_type = "Double")]
    pub score: f64,
    pub score_at: i64,
    /// JSON object of tactic to its latest contribution time.
    #[sea_orm(column_type = "Text")]
    pub tactics: String,
    /// JSON object of source stream to its latest contribution time.
    #[sea_orm(column_type = "Text")]
    pub sources: String,
    /// JSON array of the counted contributions the windows still hold.
    #[sea_orm(column_type = "Text")]
    pub contributions: String,
    pub last_contribution_at: i64,
    pub last_notable_at: Option<i64>,
    /// Bumped by every write, so a write that read an older row loses.
    pub version: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
