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

//! Entity risk: what one firing added to an entity, and why its risk raised a notable.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// The windowed rule a notable met.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RiskRule {
    /// Points within the window reached the bar.
    Score,
    /// Distinct ATT&CK tactics within the tactic window reached the bar.
    Tactics,
    /// Distinct Security sources within the window reached the bar.
    Sources,
}

impl RiskRule {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Score => "score",
            Self::Tactics => "tactics",
            Self::Sources => "sources",
        }
    }
}

/// One rule a notable met: what it counted against which bar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RiskRuleHit {
    pub rule: RiskRule,
    pub value: u32,
    pub threshold: u32,
    /// The tactics or sources counted; empty for the score rule.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<String>,
}

/// One firing's counted points on an entity; `alert_id` and `at` name the firing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RiskContribution {
    /// The detection key, so one rule on several streams counts as one detection.
    pub detection: String,
    pub alert_id: String,
    pub alert_name: String,
    /// The detection's rule title.
    pub rule: String,
    /// Sigma level, e.g. `high`; empty when the rule has none.
    #[serde(default)]
    pub level: String,
    pub points: u32,
    /// The firing's evaluation time, in microseconds.
    pub at: i64,
    /// The stream the detection read.
    #[serde(default)]
    pub source: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tactics: Vec<String>,
    /// The modifiers that raised the points.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasons: Vec<String>,
}

/// Why an entity's risk raised a notable: the rules it met and the window's contributions.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct RiskNotable {
    /// `host`, `user` or `ip`.
    pub entity_kind: String,
    /// The entity's stored identity.
    pub entity: String,
    /// The decayed score when the notable was raised.
    pub score: f64,
    pub rules: Vec<RiskRuleHit>,
    pub contributions: Vec<RiskContribution>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_a_notable_round_trips_with_its_rules_in_snake_case() {
        let notable = RiskNotable {
            entity_kind: "host".into(),
            entity: "win-fin-07".into(),
            score: 110.0,
            rules: vec![RiskRuleHit {
                rule: RiskRule::Tactics,
                value: 3,
                threshold: 3,
                items: vec!["execution".into()],
            }],
            contributions: Vec::new(),
        };
        let json = serde_json::to_value(&notable).unwrap();
        assert_eq!(json["rules"][0]["rule"], "tactics");
        let back: RiskNotable = serde_json::from_value(json).unwrap();
        assert_eq!(back, notable);
        assert_eq!(RiskRule::Sources.as_str(), "sources");
    }
}
