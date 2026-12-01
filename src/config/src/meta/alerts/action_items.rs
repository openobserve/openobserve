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
use strum::{EnumString, IntoStaticStr};
use utoipa::ToSchema;

use super::incidents::IncidentSeverity;
use crate::meta::oncall::rotation::MICROS_PER_DAY;

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ActionItemKind {
    Investigate,
    Mitigate,
    Repair,
    Detect,
    Prevent,
}

impl ActionItemKind {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ActionItemState {
    Proposed,
    Open,
    InProgress,
    Done,
    WontDo,
}

impl ActionItemState {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ActionOrigin {
    Ai,
    Human,
    System,
}

impl ActionOrigin {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, EnumString, IntoStaticStr,
)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum TrackerState {
    Pending,
    Creating,
    Linked,
    Failed,
}

impl TrackerState {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema, IntoStaticStr)]
#[serde(rename_all = "snake_case")]
#[strum(serialize_all = "snake_case")]
pub enum ActionItemChange {
    Created,
    Accepted,
    Edited,
    State,
    Tracker,
    Deleted,
}

impl ActionItemChange {
    pub fn as_str(self) -> &'static str {
        self.into()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ActionItem {
    pub id: String,
    pub org_id: String,
    pub incident_id: String,
    pub title: String,
    pub detail: Option<String>,
    pub kind: ActionItemKind,
    pub priority: IncidentSeverity,
    pub state: ActionItemState,
    pub owner_email: Option<String>,
    pub owner_team_id: Option<String>,
    pub due_at: Option<i64>,
    pub done_at: Option<i64>,
    pub done_by: Option<String>,
    pub done_proof: Option<String>,
    pub tracker_kind: Option<String>,
    pub tracker_key: Option<String>,
    pub tracker_url: Option<String>,
    pub tracker_state: Option<TrackerState>,
    pub origin: ActionOrigin,
    pub origin_ref: Option<String>,
    pub cause_class: Option<String>,
    pub service_name: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub deleted_at: Option<i64>,
    pub suggested_owner_email: Option<String>,
    pub suggested_due_at: Option<i64>,
    pub overdue: bool,
    #[serde(default)]
    pub recurrence_count: Option<u32>,
    #[serde(default)]
    pub recurrences_since_done: Option<u32>,
}

pub fn default_due(priority: IncidentSeverity, now: i64) -> i64 {
    let days = match priority {
        IncidentSeverity::P1 => 7,
        IncidentSeverity::P2 => 14,
        IncidentSeverity::P3 => 30,
        IncidentSeverity::P4 => 60,
    };
    now.saturating_add(days * MICROS_PER_DAY)
}

pub fn vague_title(title: &str) -> bool {
    let mut words = title
        .split_whitespace()
        .map(|word| word.trim_matches(|ch: char| !ch.is_alphanumeric()))
        .filter(|word| !word.is_empty());
    let Some(verb) = words.next() else {
        return true;
    };
    if words.clone().take(3).count() < 3 {
        return true;
    }
    if !verb.eq_ignore_ascii_case("improve") {
        return false;
    }
    let next = words.next().unwrap_or_default().to_ascii_lowercase();
    matches!(
        next.as_str(),
        "things"
            | "stuff"
            | "something"
            | "everything"
            | "anything"
            | "it"
            | "them"
            | "as"
            | "before"
            | "after"
            | "by"
    ) || std::iter::once(next.as_str()).chain(words).all(|word| {
        let word = word.to_ascii_lowercase();
        word.ends_with("ly") || matches!(word.as_str(), "and" | "now" | "soon" | "today" | "please")
    })
}

pub fn tracker_label(item_id: &str) -> String {
    format!("openobserve-action-{item_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s37_default_due() {
        use IncidentSeverity::*;

        let now = 82_000_000;
        for (priority, days) in [(P1, 7), (P2, 14), (P3, 30), (P4, 60)] {
            assert_eq!(default_due(priority, now), now + days * MICROS_PER_DAY);
        }
    }

    #[test]
    fn s37_vague_title() {
        for title in [
            "",
            "Improve",
            "Improve alerts",
            "Improve ! ! !",
            "Improve as soon as possible",
            "IMPROVE as quickly as possible!",
            "Improve promptly and consistently",
            "Improve things",
            "Improve things before next week",
            "Raise API timeout",
        ] {
            assert!(vague_title(title), "{title}");
        }
        assert!(!vague_title("Improve alert thresholds for checkout"));
        assert!(!vague_title("Improve rapidly rising error rates"));
        assert!(!vague_title("Add checkout latency alert"));
    }

    #[test]
    fn s37_tracker_label() {
        assert_eq!(tracker_label("followup1"), "openobserve-action-followup1");
    }
}
