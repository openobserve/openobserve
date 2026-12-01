//! `SeaORM` Entity for alert_incidents table

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, Default, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "alert_incidents")]
pub struct Model {
    /// KSUID (27 chars)
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org_id: String,
    pub number: Option<i64>,

    /// open, acknowledged, resolved
    pub status: String,
    /// P1, P2, P3, P4
    pub severity: String,

    pub group_values: Json,
    pub key_type: String,
    /// JSON: {service, upstream_services, downstream_services, ...}
    pub topology_context: Option<Json>,

    /// Timestamps in microseconds
    pub first_alert_at: i64,
    pub last_alert_at: i64,
    pub resolved_at: Option<i64>,
    pub archived_at: Option<i64>,
    pub archived_by: Option<String>,

    pub alert_count: i32,

    pub title: Option<String>,
    pub assigned_to: Option<String>,
    pub acknowledged_by: Option<String>,
    pub acknowledged_at: Option<i64>,

    pub created_at: i64,
    pub updated_at: i64,

    /// Set while a downtime mutes this incident; nothing about it notifies.
    pub muted_by_downtime_id: Option<String>,

    /// Run summary of the latest analysis run (`rca_runs`); NULL when never analyzed.
    pub rca_run_id: Option<String>,
    pub rca_state: Option<String>,
    pub rca_started_at: Option<i64>,
    pub rca_updated_at: Option<i64>,
    pub rca_outcome: Option<String>,
    pub rca_confidence: Option<String>,
    /// `RunSummaryFields` JSON.
    #[sea_orm(column_type = "Text", nullable)]
    pub rca_summary: Option<String>,
    /// Why automatic runs never start for this incident (`l0_off`); written once at creation.
    pub rca_off_reason: Option<String>,
    /// A SIEM detection fired into it; kept after the detection is deleted or edited.
    #[sea_orm(default_value = false)]
    pub security_case: bool,
    /// Every firing came from a backfill over past data, so it describes no current activity.
    #[sea_orm(default_value = false)]
    pub historical: bool,
    /// When a different detection last joined the case while someone was working it.
    pub last_detection_at: Option<i64>,

    // Incidents v2 Phase 1 columns (design 6.1); times are microseconds.
    pub owner_team_id: Option<String>,
    pub comms_owner: Option<String>,
    /// First open by a qualifying responder; never shown on the page or the timeline.
    pub first_opened_at: Option<i64>,
    pub fix_applied_at: Option<i64>,
    pub fix_applied_by: Option<String>,
    pub fix_attempt_id: Option<String>,
    pub not_recovering_at: Option<i64>,
    pub recovery_due_at: Option<i64>,
    pub mitigated_at: Option<i64>,
    pub recovered_at: Option<i64>,
    pub impact_start_at: Option<i64>,
    pub impact_end_at: Option<i64>,
    /// `confirmed`, `none` or `unknown`.
    pub customer_impact: Option<String>,
    pub resolution_cause: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub resolution_note: Option<String>,
    pub resolved_by: Option<String>,
    pub cause_reviewed_by: Option<String>,
    pub cause_reviewed_at: Option<i64>,
    pub impact_headline: Option<String>,
    #[sea_orm(column_type = "Text", nullable)]
    pub impact_source: Option<String>,
    pub cause_line: Option<String>,
    pub group_fingerprint: Option<String>,
    pub merged_into_id: Option<String>,
    #[sea_orm(default_value = 0)]
    pub reopen_count: i32,
    #[sea_orm(default_value = 0)]
    pub lifecycle_epoch: i64,
    #[sea_orm(column_type = "Text", nullable)]
    pub suggested_cause: Option<String>,
    #[sea_orm(column_type = "String(StringLen::N(32))", nullable)]
    pub cause_source: Option<String>,
    #[sea_orm(default_value = 0)]
    pub activity_n: i64,
    pub incident_type_id: Option<String>,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(has_many = "super::alert_incident_alerts::Entity")]
    Alerts,
}

impl Related<super::alert_incident_alerts::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Alerts.def()
    }
}

impl ActiveModelBehavior for ActiveModel {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_model_construction() {
        let m = Model {
            id: "inc-1".to_string(),
            org_id: "myorg".to_string(),
            number: None,
            status: "open".to_string(),
            severity: "P2".to_string(),
            group_values: serde_json::json!({"service": "api"}),
            key_type: "service".to_string(),
            topology_context: None,
            first_alert_at: 1000,
            last_alert_at: 2000,
            resolved_at: None,
            alert_count: 3,
            title: Some("High Error Rate".to_string()),
            assigned_to: None,
            acknowledged_by: None,
            acknowledged_at: None,
            created_at: 1000,
            updated_at: 2000,
            muted_by_downtime_id: None,
            rca_run_id: None,
            rca_state: None,
            rca_started_at: None,
            rca_updated_at: None,
            rca_outcome: None,
            rca_confidence: None,
            rca_summary: None,
            rca_off_reason: None,
            security_case: false,
            historical: false,
            last_detection_at: None,
            ..Default::default()
        };
        assert_eq!(m.id, "inc-1");
        assert_eq!(m.status, "open");
        assert_eq!(m.severity, "P2");
        assert_eq!(m.alert_count, 3);
        assert!(m.topology_context.is_none());
        assert!(m.resolved_at.is_none());
        assert!(m.acknowledged_by.is_none());
        assert!(m.acknowledged_at.is_none());
    }

    #[test]
    fn test_model_construction_acknowledged() {
        let m = Model {
            id: "inc-2".to_string(),
            org_id: "myorg".to_string(),
            number: None,
            status: "acknowledged".to_string(),
            severity: "P1".to_string(),
            group_values: serde_json::json!({"service": "api"}),
            key_type: "service".to_string(),
            topology_context: None,
            first_alert_at: 1000,
            last_alert_at: 2000,
            resolved_at: None,
            alert_count: 3,
            title: Some("High Error Rate".to_string()),
            assigned_to: None,
            acknowledged_by: Some("user@example.com".to_string()),
            acknowledged_at: Some(1500),
            created_at: 1000,
            updated_at: 1500,
            muted_by_downtime_id: Some("2f9K".to_string()),
            rca_run_id: None,
            rca_state: None,
            rca_started_at: None,
            rca_updated_at: None,
            rca_outcome: None,
            rca_confidence: None,
            rca_summary: None,
            rca_off_reason: None,
            security_case: false,
            historical: false,
            last_detection_at: None,
            ..Default::default()
        };
        assert_eq!(m.acknowledged_by.as_deref(), Some("user@example.com"));
        assert_eq!(m.acknowledged_at, Some(1500));
    }
}
