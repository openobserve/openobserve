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

//! `SeaORM` Entity for alert_incident_alerts junction table

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "alert_incident_alerts")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false, save_as = "bpchar")]
    pub incident_id: String,
    #[sea_orm(primary_key, auto_increment = false)]
    pub alert_id: String,
    #[sea_orm(primary_key, auto_increment = false)]
    pub alert_fired_at: i64,

    pub alert_name: String,
    pub alert_kind: String,
    /// service_discovery, trace_based, scope_match, workload_match, alert_id
    pub correlation_reason: Option<String>,
    pub created_at: i64,
    /// When THIS firing recovered. The primary key carries `alert_fired_at`, so
    /// a row is one firing; the incident resolves once every linked alert's
    /// latest row has this set. NULL = still firing.
    pub resolved_at: Option<i64>,
    /// The firing's labels as a sorted JSON object string; NULL for rows written before them.
    #[sea_orm(column_type = "Text", nullable)]
    pub labels: Option<String>,
    /// The firing's own severity (P1-P4), so a put-back can restore a level another raise hid.
    pub severity: Option<String>,
    /// JSON `{"sets": [...], "cut": bool}`: the anchor keys of the evaluation's other rows.
    #[sea_orm(column_type = "Text", nullable)]
    pub row_labels: Option<String>,
    /// The value that crossed the threshold; NULL when the firing did not say.
    pub actual_value: Option<f64>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::alert_incidents::Entity",
        from = "Column::IncidentId",
        to = "super::alert_incidents::Column::Id"
    )]
    Incident,
}

impl Related<super::alert_incidents::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Incident.def()
    }
}

impl ActiveModelBehavior for ActiveModel {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_model_construction() {
        let m = Model {
            incident_id: "inc-1".to_string(),
            alert_id: "alert-1".to_string(),
            alert_fired_at: 1000,
            alert_name: "High Error Rate".to_string(),
            alert_kind: "internal".to_string(),
            correlation_reason: Some("service_discovery".to_string()),
            created_at: 1000,
            resolved_at: None,
            labels: None,
            severity: None,
            row_labels: None,
            actual_value: None,
        };
        assert_eq!(m.incident_id, "inc-1");
        assert_eq!(m.alert_id, "alert-1");
        assert_eq!(m.alert_fired_at, 1000);
        assert_eq!(m.alert_name, "High Error Rate");
        assert!(m.correlation_reason.is_some());
    }
}
