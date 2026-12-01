// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, Eq, DeriveEntityModel)]
#[sea_orm(table_name = "autoresolve_incident_effects")]
pub struct Model {
    #[sea_orm(
        primary_key,
        auto_increment = false,
        column_type = "String(StringLen::N(27))"
    )]
    pub id: String,
    #[sea_orm(column_type = "String(StringLen::N(256))")]
    pub org: String,
    #[sea_orm(column_type = "String(StringLen::N(27))")]
    pub incident_id: String,
    #[sea_orm(column_type = "String(StringLen::N(128))")]
    pub effect_key: String,
    #[sea_orm(column_type = "String(StringLen::N(27))")]
    pub run_id: String,
    #[sea_orm(column_type = "String(StringLen::N(32))")]
    pub outcome: String,
    pub created_at_us: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::alert_incidents::Entity",
        from = "Column::IncidentId",
        to = "super::alert_incidents::Column::Id",
        on_delete = "Cascade"
    )]
    Incident,
}

impl ActiveModelBehavior for ActiveModel {}
