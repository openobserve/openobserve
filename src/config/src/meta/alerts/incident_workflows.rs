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

use serde::{Deserialize, Serialize};
use serde_json::Value;
use strum::IntoEnumIterator;
use utoipa::ToSchema;

use super::incidents::ActivityKind;
use crate::meta::autoresolve::PlatformVerdict;

pub const MAX_WORKFLOWS: usize = 50;
pub const MAX_ACTIONS: usize = 5;
pub const MAX_DEPTH: i16 = 3;
pub const MAX_ATTEMPTS: i16 = 3;
const PLACEHOLDERS: [&str; 4] = ["title", "severity", "link", "status_line"];

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = IncidentWorkflowTrigger)]
pub enum Trigger {
    IncidentOpened,
    SeverityChanged,
    PhaseChanged,
    RecoveryRelapsed,
    FieldChanged,
    ReviewPublished,
    #[serde(rename = "autoresolve_verdict")]
    AutoResolveVerdict,
}

impl Trigger {
    pub const ALL: [Self; 7] = [
        Self::IncidentOpened,
        Self::SeverityChanged,
        Self::PhaseChanged,
        Self::RecoveryRelapsed,
        Self::FieldChanged,
        Self::ReviewPublished,
        Self::AutoResolveVerdict,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::IncidentOpened => "incident_opened",
            Self::SeverityChanged => "severity_changed",
            Self::PhaseChanged => "phase_changed",
            Self::RecoveryRelapsed => "recovery_relapsed",
            Self::FieldChanged => "field_changed",
            Self::ReviewPublished => "review_published",
            Self::AutoResolveVerdict => "autoresolve_verdict",
        }
    }

    pub fn for_activity(kind: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|trigger| {
            trigger
                .activity_kinds()
                .iter()
                .any(|activity| activity.as_str() == kind)
        })
    }

    pub const fn activity_kinds(self) -> &'static [ActivityKind] {
        match self {
            Self::IncidentOpened => &[ActivityKind::Opened],
            Self::SeverityChanged => &[ActivityKind::SeverityChanged],
            Self::PhaseChanged => &[ActivityKind::RecoveryVerified, ActivityKind::Resolved],
            Self::RecoveryRelapsed => &[ActivityKind::RecoveryRelapsed],
            Self::FieldChanged => &[ActivityKind::FieldChanged],
            Self::ReviewPublished => &[ActivityKind::ReviewPublished],
            Self::AutoResolveVerdict => &[ActivityKind::AutoResolveVerdict],
        }
    }

    pub fn schema(self) -> TriggerSchema {
        let fields = if self == Self::AutoResolveVerdict {
            vec![TriggerField {
                key: "verdict",
                values: PlatformVerdict::iter()
                    .map(PlatformVerdict::as_str)
                    .collect(),
            }]
        } else {
            Vec::new()
        };
        TriggerSchema {
            trigger: self,
            fields,
        }
    }
}

impl std::str::FromStr for Trigger {
    type Err = serde::de::value::Error;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::deserialize(serde::de::value::StrDeserializer::new(value))
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowTriggerSchema)]
pub struct TriggerSchema {
    pub trigger: Trigger,
    pub fields: Vec<TriggerField>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowTriggerField)]
pub struct TriggerField {
    pub key: &'static str,
    pub values: Vec<&'static str>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = IncidentWorkflowOpenedBy)]
pub enum OpenedBy {
    Person,
    Alert,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = IncidentWorkflowCondition)]
pub enum Condition {
    Severity { values: Vec<String> },
    Type { values: Vec<String> },
    OwnerTeam { values: Vec<String> },
    Service { values: Vec<String> },
    Field { key: String, values: Vec<String> },
    OpenedBy { values: Vec<OpenedBy> },
    Verdict { values: Vec<PlatformVerdict> },
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = IncidentWorkflowAction)]
pub enum Action {
    Notify {
        destination: String,
        template: String,
    },
    PageTeam {
        team_id: String,
    },
    SetField {
        key: String,
        #[serde(deserialize_with = "Value::deserialize")]
        value: Value,
    },
    SetType {
        type_id: String,
    },
    CreateChatChannel,
    PublishStatusPage,
    AddResponder {
        user_email: String,
    },
}

impl Action {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Notify { .. } => "notify",
            Self::PageTeam { .. } => "page_team",
            Self::SetField { .. } => "set_field",
            Self::SetType { .. } => "set_type",
            Self::CreateChatChannel => "create_chat_channel",
            Self::PublishStatusPage => "publish_status_page",
            Self::AddResponder { .. } => "add_responder",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = IncidentWorkflowActionState)]
pub enum ActionState {
    Pending,
    Done,
    Failed,
    Skipped,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[schema(as = IncidentWorkflowActionOutcome)]
pub struct ActionOutcome {
    pub action: String,
    pub state: ActionState,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = IncidentWorkflowInput)]
pub struct WorkflowInput {
    pub name: String,
    pub enabled: bool,
    pub trigger: Trigger,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trigger_field_key: Option<String>,
    pub conditions: Vec<Condition>,
    pub actions: Vec<Action>,
}

impl WorkflowInput {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.name.trim().is_empty() || self.name.chars().count() > 128 {
            return Err("Workflow name must be 1–128 characters");
        }
        if self.actions.is_empty() || self.actions.len() > MAX_ACTIONS {
            return Err("A workflow must have 1–5 actions");
        }
        match (&self.trigger, self.trigger_field_key.as_deref()) {
            (Trigger::FieldChanged, Some(key)) if !key.trim().is_empty() && key.len() <= 64 => {}
            (Trigger::FieldChanged, _) => return Err("Select a trigger field"),
            (_, Some(_)) => return Err("Only field_changed accepts trigger_field_key"),
            _ => {}
        }
        if self.trigger != Trigger::AutoResolveVerdict
            && self
                .conditions
                .iter()
                .any(|condition| matches!(condition, Condition::Verdict { .. }))
        {
            return Err("Only autoresolve_verdict accepts a verdict condition");
        }
        for action in &self.actions {
            if let Action::Notify { template, .. } = action {
                if template.trim().is_empty() || template.chars().count() > 4000 {
                    return Err("Notification template must be 1–4000 characters");
                }
                render_template(template, PLACEHOLDERS)?;
            }
        }
        Ok(())
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowPreviewMatch)]
pub struct PreviewMatch {
    pub incident_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub severity: String,
    pub at: i64,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowPreviewResponse)]
pub struct PreviewResponse {
    pub matched: Vec<PreviewMatch>,
    pub of: usize,
}

#[derive(Serialize, ToSchema)]
#[schema(as = IncidentWorkflowTemplate)]
pub struct WorkflowTemplate {
    pub key: &'static str,
    pub name: &'static str,
    pub workflow: WorkflowInput,
}

pub fn templates() -> [WorkflowTemplate; 4] {
    [
        template(
            "notify_leadership_on_p1",
            "Notify leadership on P1",
            Trigger::IncidentOpened,
            Condition::Severity {
                values: vec!["P1".into()],
            },
            Action::Notify {
                destination: "<leadership destination>".into(),
                template: "{severity} {title} · {status_line} · {link}".into(),
            },
        ),
        template(
            "page_team_when_service_affected",
            "Page a team when a service is affected",
            Trigger::IncidentOpened,
            Condition::Service {
                values: vec!["<service>".into()],
            },
            Action::PageTeam {
                team_id: "<team id>".into(),
            },
        ),
        template(
            "set_field_from_service",
            "Set a field from the service",
            Trigger::IncidentOpened,
            Condition::Service {
                values: vec!["<service>".into()],
            },
            Action::SetField {
                key: "<field key>".into(),
                value: Value::String("<field value>".into()),
            },
        ),
        template(
            "open_channel_for_type",
            "Open a channel for a type",
            Trigger::IncidentOpened,
            Condition::Type {
                values: vec!["<type id>".into()],
            },
            Action::CreateChatChannel,
        ),
    ]
}

pub fn render_template(template: &str, values: [&str; 4]) -> Result<String, &'static str> {
    let mut output = String::new();
    let mut rest = template;
    while let Some(index) = rest.find(['{', '}']) {
        let (literal, field) = rest.split_at(index);
        output.push_str(literal);
        let (name, tail) = field
            .strip_prefix('{')
            .and_then(|field| field.split_once('}'))
            .ok_or("Malformed notification template placeholder")?;
        let position = PLACEHOLDERS
            .iter()
            .position(|candidate| *candidate == name)
            .ok_or("Unknown notification template placeholder")?;
        output.push_str(values[position]);
        rest = tail;
    }
    output.push_str(rest);
    Ok(output)
}

fn template(
    key: &'static str,
    name: &'static str,
    trigger: Trigger,
    condition: Condition,
    action: Action,
) -> WorkflowTemplate {
    WorkflowTemplate {
        key,
        name,
        workflow: WorkflowInput {
            name: name.into(),
            enabled: false,
            trigger,
            trigger_field_key: None,
            conditions: vec![condition],
            actions: vec![action],
        },
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn serde_rejects_unrecognized_and_forbidden_actions() {
        for verb in [
            "ack",
            "acknowledge",
            "resolve",
            "lead",
            "merge",
            "mute",
            "take_ownership",
            "assign",
            "unknown",
        ] {
            assert!(
                serde_json::from_value::<Action>(serde_json::json!({"kind": verb})).is_err(),
                "{verb}"
            );
        }
        assert!(serde_json::from_value::<Trigger>(serde_json::json!("workflow_ran")).is_err());
    }

    #[test]
    fn autoresolve_trigger_schema_uses_the_platform_verdict_values() {
        let trigger = Trigger::AutoResolveVerdict;
        let schema = serde_json::to_value(trigger.schema()).unwrap();
        assert_eq!(schema["trigger"], "autoresolve_verdict");
        assert_eq!(Trigger::for_activity("autoresolve_verdict"), Some(trigger));
        assert_eq!(Trigger::for_activity("recovery_worse"), None);
        assert_eq!(schema["fields"].as_array().unwrap().len(), 1);
        let field = &schema["fields"][0];
        assert_eq!(field["key"], "verdict");
        let [template, ..] = templates();
        let mut workflow = template.workflow;
        workflow.trigger = trigger;
        workflow.conditions = vec![
            serde_json::from_value(json!({
                "kind": "verdict",
                "values": field["values"],
            }))
            .unwrap(),
        ];
        workflow.validate().unwrap();
        workflow.trigger = Trigger::IncidentOpened;
        assert!(workflow.validate().is_err());
    }

    #[test]
    fn template_substitutes_only_the_four_placeholders_in_one_pass() {
        assert_eq!(
            render_template(
                "{title} · {severity} · {link} · {status_line}",
                ["{link}", "P1", "/incident", "Open"]
            )
            .unwrap(),
            "{link} · P1 · /incident · Open"
        );
        for template in ["{team}", "{title", "title}", "{{title}}"] {
            assert!(
                render_template(template, PLACEHOLDERS).is_err(),
                "{template}"
            );
        }
    }
}
