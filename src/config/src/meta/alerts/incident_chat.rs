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

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use strum::{EnumString, IntoStaticStr};
use utoipa::ToSchema;

use super::{incidents::IncidentSeverity, recovery::transitions::Phase};
use crate::meta::system_settings::{keys, parse_incident_severities};

pub const RESTRICTED_FACTS_TEXT: &str = "This incident is now restricted";
const MAX_CHANNEL_NAME_LEN: usize = 80;
const DEFAULT_SEVERITIES: &str = "P1,P2";
const DEFAULT_NAME_PATTERN: &str = "inc-{number}-{slug}";
const DEFAULT_ARCHIVE_DAYS: u8 = 7;

#[derive(
    Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ChatProvider {
    Slack,
    Teams,
}

impl ChatProvider {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(
    Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ChatRoomState {
    Active,
    Archived,
    Failed,
    Detached,
    Restricted,
}

impl ChatRoomState {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatVisibility {
    Public,
    Private,
}

#[derive(Debug, Clone)]
pub struct ChatSettings {
    pub channel_per_incident: bool,
    pub severities: Vec<IncidentSeverity>,
    pub name_pattern: String,
    pub visibility: ChatVisibility,
    pub archive_days: u8,
}

impl ChatSettings {
    pub fn parse(values: &BTreeMap<String, Value>) -> Result<Self, String> {
        let value = |key| {
            values
                .get(key)
                .cloned()
                .unwrap_or_else(|| Self::default_value(key))
        };
        Ok(Self {
            channel_per_incident: parse_enabled(&value(keys::CHAT_CHANNEL_PER_INCIDENT))?,
            severities: parse_incident_severities(
                &value(keys::CHAT_CHANNEL_SEVERITIES),
                keys::CHAT_CHANNEL_SEVERITIES,
            )?,
            name_pattern: parse_pattern(&value(keys::CHAT_CHANNEL_NAME_PATTERN))?.to_owned(),
            visibility: parse_visibility(&value(keys::CHAT_CHANNEL_VISIBILITY))?,
            archive_days: parse_archive_days(&value(keys::CHAT_CHANNEL_ARCHIVE_DAYS))?,
        })
    }

    pub fn default_value(key: &str) -> Value {
        match key {
            keys::CHAT_CHANNEL_PER_INCIDENT => json!(false),
            keys::CHAT_CHANNEL_SEVERITIES => json!(DEFAULT_SEVERITIES),
            keys::CHAT_CHANNEL_NAME_PATTERN => json!(DEFAULT_NAME_PATTERN),
            keys::CHAT_CHANNEL_VISIBILITY => json!(ChatVisibility::Public),
            keys::CHAT_CHANNEL_ARCHIVE_DAYS => json!(DEFAULT_ARCHIVE_DAYS),
            _ => Value::Null,
        }
    }

    pub fn validate(key: &str, value: &Value) -> Result<(), String> {
        match key {
            keys::CHAT_CHANNEL_PER_INCIDENT => parse_enabled(value).map(drop),
            keys::CHAT_CHANNEL_SEVERITIES => parse_incident_severities(value, key).map(drop),
            keys::CHAT_CHANNEL_NAME_PATTERN => parse_pattern(value).map(drop),
            keys::CHAT_CHANNEL_VISIBILITY => parse_visibility(value).map(drop),
            keys::CHAT_CHANNEL_ARCHIVE_DAYS => parse_archive_days(value).map(drop),
            _ => Err("Use the canonical spelling of the incident setting key".to_owned()),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Facts {
    pub incident_id: String,
    pub number: Option<i64>,
    pub title: String,
    pub severity: IncidentSeverity,
    pub phase: Phase,
    pub status_line: String,
    pub impact_headline: Option<String>,
    pub owner: Option<String>,
    pub comms_owner: Option<String>,
    pub owner_team: Option<String>,
    pub recovery: Option<RecoveryFacts>,
    pub status_page: Option<StatusPageFacts>,
    pub theory: Option<TheoryFacts>,
    pub autoresolve_line: Option<String>,
    pub link: String,
    pub restricted: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RecoveryFacts {
    pub state: String,
    pub due_at: Option<i64>,
    pub value_now: Option<f64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StatusPageFacts {
    pub state: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TheoryFacts {
    pub line: String,
    pub band: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum FactLine<'a> {
    Header {
        number: Option<i64>,
        title: &'a str,
        severity: IncidentSeverity,
        phase: Phase,
    },
    Status(&'a str),
    Impact(&'a str),
    Owners {
        lead: Option<&'a str>,
        comms: Option<&'a str>,
        team: Option<&'a str>,
    },
    Recovery(&'a RecoveryFacts),
    StatusPage(&'a StatusPageFacts),
    Theory(&'a TheoryFacts),
    OpenIncident(&'a str),
    Restricted {
        text: &'static str,
        link: &'a str,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ChatRoomView {
    pub provider: ChatProvider,
    pub channel_id: String,
    pub channel_name: String,
    pub state: ChatRoomState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    pub url: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatHealthState {
    Ok,
    WaitingApproval,
    Disabled,
    #[default]
    NotInstalled,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct ChatHealth {
    pub state: ChatHealthState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approve_url: Option<String>,
    pub archived_channels: u64,
}

#[derive(Debug)]
pub struct ChatRoomInput<'a> {
    pub org: &'a str,
    pub incident_id: &'a str,
    pub last_rendered_n: i64,
    pub action: ChatRoomAction<'a>,
}

#[derive(Debug)]
pub enum ChatRoomAction<'a> {
    Render {
        facts: &'a Facts,
        channel_name: &'a str,
        visibility: ChatVisibility,
    },
    Restrict {
        link: &'a str,
    },
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum ChatRoomOutcome {
    Unchanged,
    Created,
    Rendered,
    Failed,
    Restricted,
    Archived,
}

#[derive(Debug)]
pub struct ChatArchiveInput<'a> {
    pub org: &'a str,
    pub incident_id: &'a str,
    pub room_id: &'a str,
    pub reason: ChatArchiveReason,
}

#[derive(Debug)]
pub enum ChatArchiveReason {
    Resolved { review_url: String },
    Merged { target: Option<String> },
    Restricted,
}

impl ChatArchiveReason {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Resolved { .. } => "resolved",
            Self::Merged { .. } => "merged",
            Self::Restricted => "restricted",
        }
    }
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum ChatErrorKind {
    Retryable,
    RateLimited,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub struct ChatError {
    pub message: String,
    pub retry_after_us: Option<i64>,
    pub kind: ChatErrorKind,
}

pub fn wants_room(
    settings: &ChatSettings,
    severity: IncidentSeverity,
    security_case: bool,
    phase: Phase,
) -> bool {
    settings.channel_per_incident
        && settings.severities.contains(&severity)
        && !security_case
        && matches!(phase, Phase::Open | Phase::Mitigated)
}

pub fn channel_name(pattern: &str, number: &str, title: &str) -> String {
    let slug = slug(title);
    let slug = if slug.is_empty() { "incident" } else { &slug };
    pattern
        .replace("{number}", number)
        .replace("{slug}", slug)
        .bytes()
        .filter(|byte| is_name_byte(*byte))
        .take(MAX_CHANNEL_NAME_LEN)
        .map(|byte| char::from(byte.to_ascii_lowercase()))
        .collect()
}

pub fn facts_lines(facts: &Facts) -> Vec<FactLine<'_>> {
    if facts.restricted {
        return vec![FactLine::Restricted {
            text: RESTRICTED_FACTS_TEXT,
            link: &facts.link,
        }];
    }

    let mut lines = vec![
        FactLine::Header {
            number: facts.number,
            title: &facts.title,
            severity: facts.severity,
            phase: facts.phase,
        },
        FactLine::Status(&facts.status_line),
    ];
    lines.extend(facts.impact_headline.as_deref().map(FactLine::Impact));
    lines.push(FactLine::Owners {
        lead: facts.owner.as_deref(),
        comms: facts.comms_owner.as_deref(),
        team: facts.owner_team.as_deref(),
    });
    lines.extend(facts.recovery.as_ref().map(FactLine::Recovery));
    lines.extend(facts.theory.as_ref().map(FactLine::Theory));
    lines.extend(facts.status_page.as_ref().map(FactLine::StatusPage));
    lines.push(FactLine::OpenIncident(&facts.link));
    lines
}

fn slug(title: &str) -> String {
    title
        .split(|ch: char| !ch.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn is_name_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
}

fn parse_pattern(value: &Value) -> Result<&str, String> {
    value
        .as_str()
        .filter(|pattern| {
            !pattern.is_empty()
                && pattern
                    .replace("{number}", "")
                    .replace("{slug}", "")
                    .bytes()
                    .all(is_name_byte)
        })
        .ok_or_else(|| {
            "chat_channel_name_pattern must be nonempty and use only letters, digits, -, _, {number} or {slug}".to_owned()
        })
}

fn parse_enabled(value: &Value) -> Result<bool, String> {
    value
        .as_bool()
        .ok_or_else(|| "chat_channel_per_incident must be a boolean".to_owned())
}

fn parse_visibility(value: &Value) -> Result<ChatVisibility, String> {
    serde_json::from_value(value.clone())
        .map_err(|_| "chat_channel_visibility must be public or private".to_owned())
}

fn parse_archive_days(value: &Value) -> Result<u8, String> {
    value
        .as_u64()
        .filter(|days| *days <= 90)
        .map(|days| days as u8)
        .ok_or_else(|| "chat_channel_archive_days must be an integer between 0 and 90".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn room_policy_requires_opt_in_and_a_matching_non_case_open_phase() {
        let mut settings = ChatSettings::parse(&BTreeMap::new()).unwrap();
        assert!(!wants_room(
            &settings,
            IncidentSeverity::P1,
            false,
            Phase::Open
        ));
        settings.channel_per_incident = true;
        for (severity, case, phase, expected) in [
            (IncidentSeverity::P1, false, Phase::Open, true),
            (IncidentSeverity::P2, false, Phase::Mitigated, true),
            (IncidentSeverity::P3, false, Phase::Open, false),
            (IncidentSeverity::P1, true, Phase::Open, false),
            (IncidentSeverity::P1, false, Phase::Resolved, false),
            (IncidentSeverity::P1, false, Phase::MergedAway, false),
        ] {
            assert_eq!(wants_room(&settings, severity, case, phase), expected);
        }
    }

    #[test]
    fn chat_settings_require_typed_values() {
        for (key, invalid) in [
            (keys::CHAT_CHANNEL_PER_INCIDENT, json!("true")),
            (keys::CHAT_CHANNEL_SEVERITIES, json!("P0,P1")),
            (keys::CHAT_CHANNEL_VISIBILITY, json!("internal")),
            (keys::CHAT_CHANNEL_ARCHIVE_DAYS, json!(-1)),
            (keys::CHAT_CHANNEL_ARCHIVE_DAYS, json!(91)),
            (keys::CHAT_CHANNEL_ARCHIVE_DAYS, json!(7.5)),
        ] {
            assert!(ChatSettings::validate(key, &invalid).is_err(), "{key}");
        }
        for days in [0, 90] {
            assert!(ChatSettings::validate(keys::CHAT_CHANNEL_ARCHIVE_DAYS, &json!(days)).is_ok());
        }
    }

    #[test]
    fn channel_name_resolves_tokens_normalizes_and_limits_output() {
        assert_eq!(
            channel_name("INC_{number}-{slug}", "2490", " Checkout / 5XX! "),
            "inc_2490-checkout-5xx"
        );
        assert_eq!(
            channel_name(DEFAULT_NAME_PATTERN, "8", "!"),
            "inc-8-incident"
        );
        assert_eq!(
            channel_name(DEFAULT_NAME_PATTERN, "8", &"A".repeat(100)).len(),
            80
        );
        for pattern in ["", "inc-{title}", "inc {slug}", "{{slug}}", "{number"] {
            assert!(
                ChatSettings::validate(keys::CHAT_CHANNEL_NAME_PATTERN, &json!(pattern)).is_err()
            );
        }
    }

    #[test]
    fn facts_lines_keep_structured_recovery_and_ownership() {
        let facts = sample_facts();
        assert_eq!(
            facts_lines(&facts),
            vec![
                FactLine::Header {
                    number: Some(2490),
                    title: "Checkout errors",
                    severity: IncidentSeverity::P2,
                    phase: Phase::Open,
                },
                FactLine::Status("Fix applied"),
                FactLine::Impact("11.2% of requests failing"),
                FactLine::Owners {
                    lead: None,
                    comms: Some("ana@example.com"),
                    team: Some("Checkout SRE")
                },
                FactLine::Recovery(facts.recovery.as_ref().unwrap()),
                FactLine::Theory(facts.theory.as_ref().unwrap()),
                FactLine::StatusPage(facts.status_page.as_ref().unwrap()),
                FactLine::OpenIncident("https://observe.example/web/incidents/incident"),
            ]
        );
    }

    #[test]
    fn restricted_projection_contains_only_replacement_text_and_link() {
        let facts = Facts {
            restricted: true,
            ..sample_facts()
        };
        assert_eq!(
            facts_lines(&facts),
            vec![FactLine::Restricted {
                text: "This incident is now restricted",
                link: "https://observe.example/web/incidents/incident",
            }]
        );
    }

    fn sample_facts() -> Facts {
        Facts {
            number: Some(2490),
            title: "Checkout errors".into(),
            severity: IncidentSeverity::P2,
            status_line: "Fix applied".into(),
            impact_headline: Some("11.2% of requests failing".into()),
            comms_owner: Some("ana@example.com".into()),
            owner_team: Some("Checkout SRE".into()),
            recovery: Some(RecoveryFacts {
                state: "checking".into(),
                due_at: Some(1_000_000),
                value_now: Some(11.2),
            }),
            status_page: Some(StatusPageFacts {
                state: "verifying".into(),
            }),
            theory: Some(TheoryFacts {
                line: "Database saturation".into(),
                band: Some("low".into()),
            }),
            link: "https://observe.example/web/incidents/incident".into(),
            ..Facts::default()
        }
    }
}
