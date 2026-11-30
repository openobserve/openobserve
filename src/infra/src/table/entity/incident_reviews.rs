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

#[derive(Clone, Debug, Default, PartialEq, DeriveEntityModel, Eq, serde::Serialize)]
#[sea_orm(table_name = "incident_reviews")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org_id: String,
    pub incident_id: String,
    pub state: String,
    pub required: bool,
    pub due_at: Option<i64>,
    pub title: String,
    #[sea_orm(column_type = "Text")]
    pub leadership_summary: String,
    #[sea_orm(column_type = "Text")]
    pub body: String,
    #[sea_orm(column_type = "Text")]
    pub sections: String,
    #[sea_orm(column_type = "Text")]
    pub timeline: String,
    #[sea_orm(column_type = "Text", nullable)]
    pub evidence_snapshot: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub customer_statement: Option<String>,
    #[sea_orm(column_type = "Text")]
    pub ai_sections: String,
    pub source_run_id: Option<String>,
    pub author_email: String,
    #[sea_orm(column_type = "Text")]
    pub approvers: String,
    #[sea_orm(column_type = "Text")]
    pub recipients: String,
    pub approved_by: Option<String>,
    pub approved_version: Option<i32>,
    pub approved_at: Option<i64>,
    pub published_at: Option<i64>,
    #[sea_orm(column_type = "Text", nullable)]
    pub published_body: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub deliveries: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub skip_reason: Option<String>,
    pub version: i32,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub draft_state: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub draft_sections: Option<String>,
    pub draft_requested_by: Option<String>,
    pub draft_requested_at: Option<i64>,
    pub draft_token: Option<String>,
    pub draft_claimed_at: Option<i64>,
    pub draft_attempts: i32,
    #[sea_orm(column_type = "Text", nullable)]
    pub draft_error: Option<String>,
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
