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

//! `SeaORM` Entity for the `advisor_rules` table.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, Eq, DeriveEntityModel, serde::Serialize, serde::Deserialize)]
#[sea_orm(table_name = "advisor_rules")]
pub struct Model {
    /// Also the suffix of the processor the rule adds, so a rule finds its own edit.
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org: String,
    pub stream_type: String,
    pub stream_name: String,
    pub kind: String,
    #[sea_orm(column_type = "Text", nullable)]
    pub condition: Option<String>,
    pub field: Option<String>,
    pub target_hash: String,
    pub path: String,
    pub fleet_config_id: Option<String>,
    pub fleet_base_version: Option<i64>,
    pub fleet_pipeline: Option<String>,
    pub fleet_exporter: Option<String>,
    pub pipeline_id: Option<String>,
    pub state: String,
    pub reported_by_user: bool,
    pub registered_by: Option<String>,
    pub registered_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
