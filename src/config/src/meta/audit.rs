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

//! Who changed what, for the audit change log; plain data so every crate can carry it.

pub mod audit_ctx;

use std::cell::RefCell;

use serde::{Deserialize, Serialize};

tokio::task_local! {
    /// The actor of the running task; entry points set it, `record_change` reads it.
    pub static AUDIT_CTX: RefCell<AuditCtx>;
}

/// The kind of object a change row names; `object_id` is that object's own id.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ObjectType {
    Alert,
    CompositeAlert,
    Incident,
    Pipeline,
    Function,
    Destination,
    Dashboard,
    Folder,
    Stream,
    StreamSettings,
    Slo,
    AnomalyDetection,
    OncallTeam,
    OncallSchedule,
    OncallResponse,
    Fleet,
    FleetConfig,
    FleetRollout,
    AutoobserveFix,
    AiToolset,
    SyntheticsToken,
    SyntheticsVariable,
    AutoresolveResult,
    Template,
    User,
    Role,
    Group,
    ServiceAccount,
    CipherKey,
    RegexPattern,
    SyntheticsCheck,
    Report,
    OrgSetting,
}

impl ObjectType {
    pub fn as_str(self) -> &'static str {
        match self {
            ObjectType::Alert => "alert",
            ObjectType::CompositeAlert => "composite_alert",
            ObjectType::Incident => "incident",
            ObjectType::Pipeline => "pipeline",
            ObjectType::Function => "function",
            ObjectType::Destination => "destination",
            ObjectType::Dashboard => "dashboard",
            ObjectType::Folder => "folder",
            ObjectType::Stream => "stream",
            ObjectType::StreamSettings => "stream_settings",
            ObjectType::Slo => "slo",
            ObjectType::AnomalyDetection => "anomaly_detection",
            ObjectType::OncallTeam => "oncall_team",
            ObjectType::OncallSchedule => "oncall_schedule",
            ObjectType::OncallResponse => "oncall_response",
            ObjectType::Fleet => "fleet",
            ObjectType::FleetConfig => "fleet_config",
            ObjectType::FleetRollout => "fleet_rollout",
            ObjectType::AutoobserveFix => "autoobserve_fix",
            ObjectType::AiToolset => "ai_toolset",
            ObjectType::SyntheticsToken => "synthetics_token",
            ObjectType::SyntheticsVariable => "synthetics_variable",
            ObjectType::AutoresolveResult => "autoresolve_result",
            ObjectType::Template => "template",
            ObjectType::User => "user",
            ObjectType::Role => "role",
            ObjectType::Group => "group",
            ObjectType::ServiceAccount => "service_account",
            ObjectType::CipherKey => "cipher_key",
            ObjectType::RegexPattern => "regex_pattern",
            ObjectType::SyntheticsCheck => "synthetics_check",
            ObjectType::Report => "report",
            ObjectType::OrgSetting => "org_setting",
        }
    }

    /// Objects whose bodies hold credentials in fields the name-based redaction misses.
    pub fn is_credential_family(self) -> bool {
        matches!(
            self,
            ObjectType::AiToolset
                | ObjectType::SyntheticsToken
                | ObjectType::SyntheticsVariable
                | ObjectType::AutoresolveResult
                | ObjectType::CipherKey
        )
    }

    /// The object type of an authorization type key, so request rows and change rows agree.
    pub fn from_authz_key(key: &str) -> Option<Self> {
        Some(match key {
            "alert" => ObjectType::Alert,
            "incidents" => ObjectType::Incident,
            "pipeline" => ObjectType::Pipeline,
            "function" => ObjectType::Function,
            "destination" => ObjectType::Destination,
            "dashboard" => ObjectType::Dashboard,
            "stream" | "logs" | "metrics" | "traces" | "profiles" | "metadata" | "index"
            | "enrichment_table" => ObjectType::Stream,
            "fleets" => ObjectType::Fleet,
            "fleet_configs" => ObjectType::FleetConfig,
            "oncall_response" => ObjectType::OncallResponse,
            "ai_toolsets" => ObjectType::AiToolset,
            "template" => ObjectType::Template,
            "user" => ObjectType::User,
            "role" => ObjectType::Role,
            "group" => ObjectType::Group,
            "service_accounts" => ObjectType::ServiceAccount,
            "cipher_keys" => ObjectType::CipherKey,
            "re_patterns" => ObjectType::RegexPattern,
            "synthetics" => ObjectType::SyntheticsCheck,
            "report" => ObjectType::Report,
            _ => return None,
        })
    }
}

impl std::fmt::Display for ObjectType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeAction {
    Create,
    Update,
    Delete,
    Pause,
    Resolve,
    Ack,
}

impl ChangeAction {
    /// An enable toggle: turning the object off is a pause, turning it on an update.
    pub fn toggle(enabled: bool) -> Self {
        if enabled {
            ChangeAction::Update
        } else {
            ChangeAction::Pause
        }
    }

    /// A save that changed an object: one that flipped `enabled` is that toggle, else an update.
    pub fn edit(was_enabled: bool, enabled: bool) -> Self {
        if was_enabled == enabled {
            ChangeAction::Update
        } else {
            ChangeAction::toggle(enabled)
        }
    }
}

/// What a route records when its method alone would say otherwise.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditAs {
    /// The route reads, validates, previews, tests, polls or runs ad hoc.
    NotAChange,
    Action(ChangeAction),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorKind {
    User,
    Job,
    Webhook,
    AiAgent,
}

impl ActorKind {
    /// As it serializes, so a `user_email` prefix matches the row's `actor_kind`.
    pub fn as_str(self) -> &'static str {
        match self {
            ActorKind::User => "user",
            ActorKind::Job => "job",
            ActorKind::Webhook => "webhook",
            ActorKind::AiAgent => "ai_agent",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Ui,
    Api,
    Link,
    Phone,
    Slack,
    Internal,
}

/// The actor an entry point runs as; `trace_id` becomes `caused_by` on the changes it makes.
#[derive(Clone, Debug, PartialEq)]
pub struct AuditCtx {
    pub actor_kind: ActorKind,
    pub actor: String,
    /// What people call `actor` when it is an id, such as a webhook integration's name.
    pub actor_name: Option<String>,
    pub channel: Channel,
    pub on_behalf_of: Option<String>,
    pub agent_session_id: Option<String>,
    pub trace_id: String,
    /// Super-cluster replay applies another region's change, which that region recorded.
    pub replay: bool,
}

impl AuditCtx {
    pub fn user(email: impl Into<String>, channel: Channel, trace_id: impl Into<String>) -> Self {
        Self::new(ActorKind::User, email, channel, trace_id)
    }

    pub fn job(name: impl Into<String>, trace_id: impl Into<String>) -> Self {
        Self::new(ActorKind::Job, name, Channel::Internal, trace_id)
    }

    pub fn webhook(
        integration_id: impl Into<String>,
        integration_name: impl Into<String>,
        trace_id: impl Into<String>,
    ) -> Self {
        Self {
            actor_name: Some(integration_name.into()),
            ..Self::new(ActorKind::Webhook, integration_id, Channel::Api, trace_id)
        }
    }

    pub fn replay() -> Self {
        Self {
            replay: true,
            ..Self::job("super_cluster_replay", String::new())
        }
    }

    pub fn new(
        actor_kind: ActorKind,
        actor: impl Into<String>,
        channel: Channel,
        trace_id: impl Into<String>,
    ) -> Self {
        Self {
            actor_kind,
            actor: actor.into(),
            actor_name: None,
            channel,
            on_behalf_of: None,
            agent_session_id: None,
            trace_id: trace_id.into(),
            replay: false,
        }
    }

    /// The row's `user_email`: the person the call is for, else `<actor_kind>:<name>`.
    pub fn user_email(&self) -> String {
        if let Some(person) = self.on_behalf_of.as_deref().filter(|p| !p.is_empty()) {
            return person.to_string();
        }
        match self.actor_kind {
            ActorKind::User => self.actor.clone(),
            kind => format!(
                "{}:{}",
                kind.as_str(),
                self.actor_name.as_deref().unwrap_or(&self.actor)
            ),
        }
    }
}

/// A response extension a handler sets to name what its request changed; each set field wins.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AuditChange {
    pub object_type: Option<ObjectType>,
    pub object_id: Option<String>,
    pub action: Option<ChangeAction>,
    pub reason: Option<String>,
    pub before: Option<serde_json::Value>,
    pub after: Option<serde_json::Value>,
    /// The request succeeded but changed nothing, so its row carries no action.
    pub unchanged: bool,
}

impl AuditChange {
    /// The object a create made, so its row names the new id rather than the parent folder.
    pub fn created(object_type: ObjectType, object_id: impl Into<String>) -> Self {
        Self {
            object_type: Some(object_type),
            object_id: Some(object_id.into()),
            ..Default::default()
        }
    }

    /// An enable toggle: turning the object off is a pause, turning it on an update.
    pub fn toggled(object_type: ObjectType, object_id: impl Into<String>, enabled: bool) -> Self {
        Self {
            action: Self::toggle(enabled).action,
            ..Self::created(object_type, object_id)
        }
    }

    /// An enable toggle of the objects the route names, as [`Self::toggled`] acts on one.
    pub fn toggle(enabled: bool) -> Self {
        Self {
            action: Some(ChangeAction::toggle(enabled)),
            ..Default::default()
        }
    }

    /// An ack or resolve of `object_id`.
    pub fn acted(
        object_type: ObjectType,
        object_id: impl Into<String>,
        action: ChangeAction,
    ) -> Self {
        Self {
            action: Some(action),
            ..Self::created(object_type, object_id)
        }
    }

    /// A save that made `action`, or none when it stored what was already there.
    pub fn saved(action: Option<ChangeAction>) -> Self {
        Self {
            action,
            ..Default::default()
        }
        .if_changed(action.is_some())
    }

    /// This mark when the request changed something, else the same mark flagged unchanged.
    pub fn if_changed(self, changed: bool) -> Self {
        Self {
            unchanged: !changed,
            ..self
        }
    }

    /// `response`, carrying this change to the audit middleware.
    pub fn attach(self, mut response: axum::response::Response) -> axum::response::Response {
        response.extensions_mut().insert(self);
        response
    }
}

/// The change a successful request made: its route's override, else its method's default.
pub fn route_change(method: &str, route: Option<AuditAs>) -> Option<ChangeAction> {
    match route {
        Some(AuditAs::NotAChange) => None,
        Some(AuditAs::Action(action)) => Some(action),
        None => match method {
            "POST" => Some(ChangeAction::Create),
            "PUT" | "PATCH" => Some(ChangeAction::Update),
            "DELETE" => Some(ChangeAction::Delete),
            _ => None,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_email_names_the_person_acting_or_acted_for_else_the_kind_and_name() {
        let agent = AuditCtx::new(ActorKind::AiAgent, "assistant", Channel::Slack, "");
        let for_person = |person: &str| AuditCtx {
            on_behalf_of: Some(person.to_string()),
            ..agent.clone()
        };
        for (ctx, want) in [
            (
                AuditCtx::user("alice@acme.io", Channel::Ui, ""),
                "alice@acme.io",
            ),
            (AuditCtx::job("ingestion", ""), "job:ingestion"),
            (
                AuditCtx::webhook("int-7", "ops webhook", ""),
                "webhook:ops webhook",
            ),
            (for_person("bob@acme.io"), "bob@acme.io"),
            (for_person(""), "ai_agent:assistant"),
            (agent, "ai_agent:assistant"),
        ] {
            assert_eq!(ctx.user_email(), want);
            let kind = serde_json::to_value(ctx.actor_kind).unwrap();
            assert_eq!(kind.as_str(), Some(ctx.actor_kind.as_str()));
        }
    }
}
