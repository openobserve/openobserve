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

//! The RCA agent's context — subject-generic, so an alert-subject run and an incident-subject run
//! build the same shape.

use serde::{Deserialize, Serialize};

use super::subject::SubjectType;
use crate::meta::alerts::priority::AlertPriority;

pub const MAX_BUNDLE_ITEMS: usize = 12;
pub const MAX_OFFERED_ACTIONS: usize = 6;
pub const LOCAL_SERVING_REGION: &str = "local";
const CONTEXT_LEAD_US: i64 = 2 * 60 * 60 * 1_000_000;

/// What the RCA agent is told about the thing it is investigating.
///
/// A field it has nothing to say about is omitted from the wire, never sent as `null` — `o2-ai`
/// routes on key presence, which a null satisfies.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RcaContext {
    pub subject_type: SubjectType,
    pub subject_id: String,
    /// Omitted, never null: the agent routes on `"incident_id" in context`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub incident_id: Option<String>,
    pub org_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_analysis: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub severity: Option<AlertPriority>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub past_causes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alert_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<EvidenceBundle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact_start_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_start_us: Option<i64>,
    /// Set only for a resolved subject, so an open one keeps the legacy wire bytes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_end_us: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_alert_at_us: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fired_at_us: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub affected_services: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_reads_allowed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<RcaCapabilities>,
}

impl RcaContext {
    pub fn new(
        subject_type: SubjectType,
        subject_id: impl Into<String>,
        org_id: impl Into<String>,
    ) -> Self {
        let subject_id = subject_id.into();
        Self {
            subject_type,
            incident_id: (subject_type == SubjectType::Incident).then(|| subject_id.clone()),
            subject_id,
            org_id: org_id.into(),
            previous_analysis: None,
            severity: None,
            past_causes: Vec::new(),
            alert_name: None,
            stream: None,
            dimensions: None,
            evidence: None,
            impact_start_at: None,
            window_start_us: None,
            window_end_us: None,
            first_alert_at_us: None,
            fired_at_us: None,
            affected_services: Vec::new(),
            history_reads_allowed: None,
            capabilities: None,
        }
    }

    /// A non-positive anchor is no time at all, so it sets no window.
    pub fn with_window(mut self, impact_start_at: i64) -> Self {
        if impact_start_at <= 0 {
            return self;
        }
        self.impact_start_at = Some(impact_start_at);
        self.window_start_us = Some(impact_start_at.saturating_sub(CONTEXT_LEAD_US));
        self
    }

    /// Ends the window the same lead after the subject resolved; an open or unknown end sets none.
    pub fn with_window_end(mut self, resolved_at: Option<i64>) -> Self {
        let Some(resolved_at) = resolved_at.filter(|at| *at > 0) else {
            return self;
        };
        let end = resolved_at.saturating_add(CONTEXT_LEAD_US);
        if self.window_start_us.is_none_or(|start| start < end) {
            self.window_end_us = Some(end);
        }
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RcaCapabilities {
    pub edition: RcaEdition,
    #[serde(default)]
    pub service_versions: bool,
    #[serde(default)]
    pub service_streams: bool,
    #[serde(default)]
    pub incident_events: bool,
    #[serde(default)]
    pub service_graph_edge_trend: bool,
    #[serde(default)]
    pub super_cluster: bool,
    #[serde(default, skip_serializing_if = "optional_text_is_empty")]
    pub serving_region: Option<String>,
    /// Whether the org has a traces stream, read when the run starts; `None` is unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traces: Option<bool>,
}

impl RcaCapabilities {
    pub fn oss() -> Self {
        Self {
            edition: RcaEdition::Oss,
            service_versions: false,
            service_streams: false,
            incident_events: false,
            service_graph_edge_trend: false,
            super_cluster: false,
            serving_region: Some(LOCAL_SERVING_REGION.to_string()),
            traces: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RcaEdition {
    Oss,
    Enterprise,
    Cloud,
}

/// The engine's findings for the issue behind an incident; the model starts from them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceBundle {
    pub version: u32,
    pub issue: String,
    /// At most [MAX_BUNDLE_ITEMS].
    pub items: Vec<BundleItem>,
    /// At most [MAX_OFFERED_ACTIONS]; the model may name only these.
    pub actions: Vec<OfferedAction>,
    pub not_checked: Vec<String>,
    pub settled: bool,
}

/// Ids are `B1`, `B2`, ... so they never read as the ledger's `e3` evidence ids.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BundleItem {
    pub id: String,
    pub role: BundleRole,
    pub text: String,
    /// Microseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grade: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BundleRole {
    Cause,
    Impact,
}

/// A link or reviewed insight the step may point at; `from` names the items that offer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfferedAction {
    pub id: String,
    pub label: String,
    pub target: String,
    pub from: Vec<String>,
}

fn optional_text_is_empty(text: &Option<String>) -> bool {
    text.as_ref().is_none_or(String::is_empty)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rca_context_json_keeps_the_legacy_bytes_when_new_fields_are_empty() {
        let context = RcaContext::new(SubjectType::Alert, "al_ckt#1", "default");
        assert_eq!(
            serde_json::to_string(&context).unwrap(),
            r#"{"subject_type":"alert","subject_id":"al_ckt#1","org_id":"default"}"#
        );
        assert_eq!(
            serde_json::to_string(&RcaContext::new(SubjectType::Incident, "inc_1", "default"))
                .unwrap(),
            r#"{"subject_type":"incident","subject_id":"inc_1","incident_id":"inc_1","org_id":"default"}"#
        );
        assert_eq!(
            serde_json::to_string(&context).unwrap(),
            serde_json::to_string(&base(SubjectType::Alert, None)).unwrap()
        );
        let json = serde_json::to_value(context).unwrap();
        for key in [
            "impact_start_at",
            "window_start_us",
            "window_end_us",
            "first_alert_at_us",
            "fired_at_us",
            "affected_services",
            "history_reads_allowed",
            "capabilities",
        ] {
            assert!(json.get(key).is_none(), "{key}: {json}");
        }
    }

    #[test]
    fn rca_context_json_sends_each_new_field_when_set_and_never_null() {
        let mut context = RcaContext::new(SubjectType::Incident, "inc_1", "default")
            .with_window(14 * 3_600_000_000)
            .with_window_end(Some(15 * 3_600_000_000));
        context.first_alert_at_us = Some(14 * 3_600_000_000);
        context.fired_at_us = Some(14 * 3_600_000_000);
        context.affected_services = vec!["checkout".into()];
        context.history_reads_allowed = Some(false);
        context.capabilities = Some(RcaCapabilities::oss());
        let json = serde_json::to_value(&context).unwrap();
        for key in [
            "impact_start_at",
            "window_start_us",
            "window_end_us",
            "first_alert_at_us",
            "fired_at_us",
            "affected_services",
            "history_reads_allowed",
            "capabilities",
        ] {
            assert!(!json[key].is_null(), "{key}: {json}");
        }
        assert_eq!(json["history_reads_allowed"], false);
        assert_eq!(json["capabilities"]["serving_region"], LOCAL_SERVING_REGION);
        assert_eq!(json.as_object().unwrap().len(), 12, "{json}");
    }

    #[test]
    fn impact_and_alert_windows_start_two_hours_before_their_subject() {
        let onset = 14 * 3_600_000_000;
        let incident =
            RcaContext::new(SubjectType::Incident, "inc_1", "default").with_window(onset);
        assert_eq!(incident.impact_start_at, Some(onset));
        assert_eq!(incident.window_start_us, Some(12 * 3_600_000_000));
        let alert = RcaContext::new(SubjectType::Alert, "al_1#1", "default").with_window(onset);
        assert_eq!(alert.window_start_us, incident.window_start_us);
    }

    #[test]
    fn a_non_positive_anchor_sets_no_window() {
        for anchor in [0, -1] {
            let context = RcaContext::new(SubjectType::Incident, "inc_1", "default")
                .with_window(anchor)
                .with_window_end(Some(anchor));
            assert_eq!(context.impact_start_at, None);
            assert_eq!(context.window_start_us, None);
            assert_eq!(context.window_end_us, None);
        }
    }

    #[test]
    fn a_resolved_subject_ends_its_window_one_lead_after_it_resolved() {
        let hour = 3_600_000_000;
        let open = RcaContext::new(SubjectType::Incident, "inc_1", "default")
            .with_window(14 * hour)
            .with_window_end(None);
        assert_eq!(open.window_end_us, None);
        let resolved = open.clone().with_window_end(Some(15 * hour));
        assert_eq!(resolved.window_end_us, Some(17 * hour));
        let before_start = open.with_window_end(Some(9 * hour));
        assert_eq!(before_start.window_end_us, None);
    }

    #[test]
    fn oss_capabilities_name_the_available_reads() {
        let json = serde_json::to_value(RcaCapabilities::oss()).unwrap();
        assert_eq!(json["edition"], "oss");
        assert_eq!(json["service_versions"], false);
        assert_eq!(json["service_streams"], false);
        assert_eq!(json["incident_events"], false);
        assert_eq!(json["service_graph_edge_trend"], false);
        assert_eq!(json["super_cluster"], false);
        assert_eq!(json["serving_region"], "local");
        assert!(
            json.get("traces").is_none(),
            "unknown traces stay off the wire"
        );
        let known = RcaCapabilities {
            traces: Some(false),
            ..RcaCapabilities::oss()
        };
        assert_eq!(serde_json::to_value(known).unwrap()["traces"], false);
    }

    fn base(subject_type: SubjectType, incident_id: Option<String>) -> RcaContext {
        let mut context = RcaContext::new(subject_type, "al_ckt#1", "default");
        context.incident_id = incident_id;
        context
    }

    /// Pins the exact wire shape: an alert subject omits the key entirely,
    /// never sends it as `null`.
    #[test]
    fn test_incident_id_present_for_incident_absent_for_alert() {
        let incident = base(SubjectType::Incident, Some("inc_1".to_string()));
        let json = serde_json::to_value(&incident).unwrap();
        assert_eq!(json["incident_id"], serde_json::json!("inc_1"));

        let alert = base(SubjectType::Alert, None);
        let json = serde_json::to_value(&alert).unwrap();
        assert!(
            !json.as_object().unwrap().contains_key("incident_id"),
            "an alert subject must omit incident_id, not null it: {json}"
        );
    }

    #[test]
    fn test_past_causes_omitted_when_empty_present_when_not() {
        let empty = base(SubjectType::Alert, None);
        let json = serde_json::to_value(&empty).unwrap();
        assert!(!json.as_object().unwrap().contains_key("past_causes"));

        let mut with_causes = base(SubjectType::Alert, None);
        with_causes.past_causes = vec!["2x timeout".to_string()];
        let json = serde_json::to_value(&with_causes).unwrap();
        assert_eq!(json["past_causes"], serde_json::json!(["2x timeout"]));
    }

    /// I2: the alert-only keys are additive. An unchanged `o2-ai` reads the
    /// keys it knows and never sees the rest, so they must be absent — not
    /// null — when there is nothing to say.
    #[test]
    fn test_the_alert_keys_are_sent_when_set_and_omitted_when_not() {
        let bare = base(SubjectType::Alert, None);
        let json = serde_json::to_value(&bare).unwrap();
        let keys = json.as_object().unwrap();
        for key in ["alert_name", "stream", "dimensions", "severity", "evidence"] {
            assert!(
                !keys.contains_key(key),
                "{key} must be omitted, not null: {json}"
            );
        }

        let mut full = base(SubjectType::Alert, None);
        full.alert_name = Some("payment-api high error rate".to_string());
        full.stream = Some("payment_api_errors".to_string());
        full.dimensions = Some(serde_json::json!({ "service": "payments" }));
        full.severity = Some(crate::meta::alerts::priority::AlertPriority::P2);
        let json = serde_json::to_value(&full).unwrap();
        assert_eq!(
            json["alert_name"],
            serde_json::json!("payment-api high error rate")
        );
        assert_eq!(json["stream"], serde_json::json!("payment_api_errors"));
        assert_eq!(
            json["dimensions"],
            serde_json::json!({ "service": "payments" })
        );
        // A bare int, not "P2" — `format_severity` in `o2-ai` renders the scale.
        assert_eq!(json["severity"], serde_json::json!(2));

        full.evidence = Some(EvidenceBundle {
            version: 1,
            issue: "Logs stream k8s-prod stopped".to_string(),
            items: vec![BundleItem {
                id: "B1".to_string(),
                role: BundleRole::Cause,
                text: "Pipeline mask-pii started failing".to_string(),
                at: Some(1_700_000_000_000_000),
                grade: None,
            }],
            actions: vec![OfferedAction {
                id: "A1".to_string(),
                label: "Open pipeline".to_string(),
                target: "/pipelines/mask-pii".to_string(),
                from: vec!["B1".to_string()],
            }],
            not_checked: Vec::new(),
            settled: false,
        });
        let json = serde_json::to_value(&full).unwrap();
        assert_eq!(json["evidence"]["items"][0]["role"], "cause");
        assert!(
            !json["evidence"]["items"][0]
                .as_object()
                .unwrap()
                .contains_key("grade")
        );
        assert_eq!(
            json["evidence"]["actions"][0]["from"],
            serde_json::json!(["B1"])
        );
    }
}
