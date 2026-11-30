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

use std::collections::{HashMap, HashSet};

use common::meta::organization::AiDataSharingLevel;
use config::meta::{
    alerts::reviews::{EvidenceItem, MAX_EVIDENCE_ITEMS},
    oncall::rca_run::{Hypothesis, HypothesisStatus, Polarity, subject},
};
use serde_json::{Value, json};

use super::{super::evidence, result_summary};

pub(super) struct Analysis {
    pub evidence: Vec<Value>,
    pub hypotheses: Vec<Value>,
    pub actors: Vec<String>,
}

pub(super) fn project(
    records: &[evidence::Record],
    level: AiDataSharingLevel,
    redacted: &HashSet<&str>,
) -> Analysis {
    let mut analysis = Analysis {
        evidence: Vec::new(),
        hypotheses: Vec::new(),
        actors: Vec::new(),
    };
    for record in records {
        if analysis.evidence.len() == MAX_EVIDENCE_ITEMS {
            break;
        }
        let mut aliases = HashMap::new();
        for entry in &record.result.evidence {
            if analysis.evidence.len() == MAX_EVIDENCE_ITEMS {
                break;
            }
            if let Some(item) = evidence::project(record, entry)
                && !redacted.contains(item.id.as_str())
            {
                for id in &entry.ids {
                    aliases.insert(id.as_str(), item.id.clone());
                }
                analysis.evidence.push(evidence_fields(item, level));
            }
        }
        let ledger = &record.result.ledger;
        let lead = subject(ledger).map(|hypothesis| &hypothesis.id);
        analysis
            .hypotheses
            .extend(ledger.hypotheses.iter().map(|hypothesis| {
                hypothesis_fields(hypothesis, lead == Some(&hypothesis.id), &aliases)
            }));
        analysis.actors.push(record.run.started_by.clone());
        analysis
            .actors
            .extend(record.result.steer_authors.values().cloned());
    }
    analysis
}

fn evidence_fields(item: EvidenceItem, level: AiDataSharingLevel) -> Value {
    let mut value = json!({
        "id": item.id,
        "streams": item.streams,
        "start_us": item.start_us,
        "end_us": item.end_us,
    });
    if let Some(query) = item.query {
        value["query"] = json!(query);
    }
    if let Some(summary) = item
        .result_summary
        .as_ref()
        .and_then(Value::as_str)
        .and_then(|summary| result_summary(summary.to_string(), level))
    {
        value["result_summary"] = json!(summary);
    }
    if let Some(duration_ms) = item.duration_ms {
        value["duration_ms"] = json!(duration_ms);
    }
    value
}

fn hypothesis_fields(
    hypothesis: &Hypothesis,
    lead: bool,
    aliases: &HashMap<&str, String>,
) -> Value {
    let (verdict, role) = match hypothesis.status {
        HypothesisStatus::RuledOut => ("refuted", Some("ruled_out")),
        HypothesisStatus::Contributing => ("supported", Some("contributing")),
        HypothesisStatus::RootCause => ("supported", Some("lead")),
        HypothesisStatus::Likely | HypothesisStatus::Symptom => {
            ("supported", lead.then_some("lead"))
        }
        _ => ("open", lead.then_some("lead")),
    };
    let mut ids = Vec::new();
    for item in &hypothesis.evidence {
        if verdict == "refuted" && item.polarity == Polarity::Supports {
            continue;
        }
        if let Some(id) = aliases.get(item.id.as_str())
            && !ids.contains(&id)
        {
            ids.push(id);
        }
    }
    let mut value =
        json!({"statement": hypothesis.statement, "verdict": verdict, "evidence_ids": ids});
    if let Some(role) = role {
        value["role"] = json!(role);
    }
    value
}
