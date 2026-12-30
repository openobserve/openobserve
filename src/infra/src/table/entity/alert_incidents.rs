//! `SeaORM` Entity for alert_incidents table

use sea_orm::entity::prelude::*;

#[derive(Clone, Debug, PartialEq, DeriveEntityModel, Eq)]
#[sea_orm(table_name = "alert_incidents")]
pub struct Model {
    /// KSUID (27 chars)
    #[sea_orm(primary_key, auto_increment = false, save_as = "bpchar")]
    pub id: String,
    pub org_id: String,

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
    /// `CaseVerdict` of the latest close; cleared on reopen.
    pub verdict: Option<String>,
    /// Who closed it last; the system user when the system did.
    pub resolved_by: Option<String>,
    /// When a person first acted on the case; never cleared, so a reopen keeps it.
    pub triaged_at: Option<i64>,
    /// When a person must first act on the case; cleared once one does.
    pub sla_ack_due_at: Option<i64>,
    /// When the case must be closed; cleared by the close.
    pub sla_resolve_due_at: Option<i64>,
    /// Case creation or the latest reopen; both SLA clocks run from it.
    pub sla_started_at: Option<i64>,
    /// Id of the Security team whose queue holds the case.
    pub team: Option<String>,
    /// When the case was last handed from one analyst to its current one.
    pub handed_off_at: Option<i64>,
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
            verdict: None,
            resolved_by: None,
            triaged_at: None,
            sla_ack_due_at: None,
            sla_resolve_due_at: None,
            sla_started_at: None,
            team: None,
            handed_off_at: None,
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
            verdict: None,
            resolved_by: None,
            triaged_at: None,
            sla_ack_due_at: None,
            sla_resolve_due_at: None,
            sla_started_at: None,
            team: None,
            handed_off_at: None,
        };
        assert_eq!(m.acknowledged_by.as_deref(), Some("user@example.com"));
        assert_eq!(m.acknowledged_at, Some(1500));
    }
}
