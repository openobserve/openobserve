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

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, Default, PartialEq, Eq, DeriveEntityModel)]
#[sea_orm(table_name = "incident_action_items")]
pub struct Model {
    #[sea_orm(
        primary_key,
        auto_increment = false,
        column_type = "String(StringLen::N(27))"
    )]
    pub id: String,
    #[sea_orm(column_type = "String(StringLen::N(256))")]
    pub org_id: String,
    #[sea_orm(column_type = "String(StringLen::N(27))")]
    pub incident_id: String,
    #[sea_orm(column_type = "String(StringLen::N(256))")]
    pub title: String,
    #[sea_orm(column_type = "Text", nullable)]
    pub detail: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(16))")]
    pub kind: String,
    #[sea_orm(column_type = "String(StringLen::N(16))")]
    pub priority: String,
    #[sea_orm(column_type = "String(StringLen::N(16))")]
    pub state: String,
    #[sea_orm(column_type = "String(StringLen::N(256))", nullable)]
    pub owner_email: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(27))", nullable)]
    pub owner_team_id: Option<String>,
    pub due_at: Option<i64>,
    pub done_at: Option<i64>,
    #[sea_orm(column_type = "String(StringLen::N(256))", nullable)]
    pub done_by: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub done_proof: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(16))", nullable)]
    pub tracker_kind: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(256))", nullable)]
    pub tracker_key: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub tracker_url: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(16))", nullable)]
    pub tracker_state: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(16))")]
    pub origin: String,
    #[sea_orm(column_type = "Text", nullable)]
    pub origin_ref: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(32))", nullable)]
    pub cause_class: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(256))", nullable)]
    pub service_name: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(256))")]
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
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
