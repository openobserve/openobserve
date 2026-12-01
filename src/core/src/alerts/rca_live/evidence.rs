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

use config::meta::{
    oncall::{
        confidence::{ToolCallRecord, UnverifiedCitation, is_prometheus_tool},
        rca_run::{
            EvidenceEntry, EvidenceTarget, RcaRunRecord, ReplayAccess, ReplayDenialReason,
            ReplayDeniedStream,
        },
    },
    stream::StreamType,
};
use serde_json::Value;

use crate::authz::{self, Denial, QuerySource, ResolvedSources};

pub(super) struct EvidenceProjection {
    evidence: Vec<ReplaySources>,
    unverified: Vec<ReplaySources>,
    all: ResolvedSources,
}

impl EvidenceProjection {
    pub(super) fn new(
        org_id: &str,
        entries: &[EvidenceEntry],
        unverified: &[UnverifiedCitation],
        tool_log: &[ToolCallRecord],
    ) -> Self {
        let mut calls = HashMap::new();
        for call in tool_log.iter().filter(|call| call.success) {
            calls.entry(call.call_id.as_str()).or_insert(call);
        }
        let evidence: Vec<_> = entries
            .iter()
            .map(|entry| {
                ReplaySources::verified(org_id, entry, calls.get(entry.call_id.as_str()).copied())
            })
            .collect();
        let unverified: Vec<_> = unverified
            .iter()
            .map(|citation| ReplaySources::unverified(org_id, citation))
            .collect();
        let mut all = ResolvedSources::default();
        for sources in evidence.iter().chain(&unverified) {
            if let ReplaySources::Known(resolved) = sources {
                merge_sources(&mut all, resolved);
            }
        }
        Self {
            evidence,
            unverified,
            all,
        }
    }

    pub(super) async fn visibility(&self, viewer: &str) -> EvidenceVisibility {
        let denials = self.denials(viewer).await;
        EvidenceVisibility {
            evidence: self
                .evidence
                .iter()
                .map(|sources| sources.access(&denials))
                .collect(),
            unverified: self
                .unverified
                .iter()
                .map(|sources| sources.access(&denials) == Some(ReplayAccess::Allowed))
                .collect(),
        }
    }

    async fn denials(&self, viewer: &str) -> Vec<Denial> {
        if self.all.streams.is_empty() {
            return Vec::new();
        }
        let checker = authz::active_checker();
        authz::authorize_resolved(checker.as_ref(), viewer, &self.all)
            .await
            .err()
            .map_or_else(Vec::new, |error| error.denials)
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct EvidenceVisibility {
    evidence: Vec<Option<ReplayAccess>>,
    unverified: Vec<bool>,
}

impl EvidenceVisibility {
    pub(super) fn apply(
        &self,
        evidence: &mut [EvidenceEntry],
        unverified: &mut [UnverifiedCitation],
    ) {
        let mut hidden = HashSet::new();
        for (entry, access) in evidence.iter_mut().zip(&self.evidence) {
            entry.replay_access.clone_from(access);
            if !matches!(access, Some(ReplayAccess::Allowed)) {
                entry.capture = None;
            }
            if matches!(
                entry.replay_access,
                Some(ReplayAccess::Denied { .. } | ReplayAccess::Unavailable)
            ) {
                entry.redact();
                hidden.insert(entry.number);
            }
        }
        for citation in evidence.iter_mut().flat_map(|entry| &mut entry.citations) {
            if citation
                .explained_by
                .as_ref()
                .is_some_and(|link| hidden.contains(&link.evidence_number))
            {
                citation.explained_by = None;
            }
        }
        for (item, allowed) in unverified.iter_mut().zip(&self.unverified) {
            if *allowed {
                retain_recorded_query(item);
                item.replay_targets.clear();
            } else {
                item.redact();
            }
        }
    }
}

enum ReplaySources {
    NotReplayable,
    Unavailable,
    Known(ResolvedSources),
}

impl ReplaySources {
    fn verified(org_id: &str, entry: &EvidenceEntry, call: Option<&ToolCallRecord>) -> Self {
        if let Some(call) = call
            && is_replay_tool(&call.tool)
        {
            if entry.link != call.target {
                return Self::Unavailable;
            }
            return Self::resolve(query_source(
                org_id,
                &call.tool,
                call.stream_type.as_deref(),
                &call.target,
                call.replay_source_incomplete,
            ));
        }
        let link = &entry.link;
        if link.sql.is_some() || link.promql.is_some() || !link.streams.is_empty() {
            return Self::Unavailable;
        }
        Self::NotReplayable
    }

    fn unverified(org_id: &str, citation: &UnverifiedCitation) -> Self {
        let sources = citation.replay_targets.iter().map(|attempt| {
            query_source(
                org_id,
                &attempt.tool,
                attempt.stream_type.as_deref(),
                &attempt.target,
                attempt.replay_source_incomplete,
            )
        });
        Self::resolve(sources.collect::<Option<Vec<_>>>().into_iter().flatten())
    }

    fn resolve(sources: impl IntoIterator<Item = QuerySource>) -> Self {
        let sources = sources.into_iter().collect::<Vec<_>>();
        let mut resolved = authz::resolve_query_sources(&sources);
        if resolved.streams.is_empty() || !resolved.unparseable.is_empty() {
            return Self::Unavailable;
        }
        resolved.resource_texts.clear();
        Self::Known(resolved)
    }

    fn access(&self, denials: &[Denial]) -> Option<ReplayAccess> {
        match self {
            Self::NotReplayable => None,
            Self::Unavailable => Some(ReplayAccess::Unavailable),
            Self::Known(resolved) => Some(source_access(resolved, denials)),
        }
    }
}

pub async fn project_run_result(org_id: &str, viewer: &str, result: &mut Value, v2: bool) {
    if !v2 {
        strip_raw_metadata(result);
        return;
    }
    let Ok(mut record) = serde_json::from_value::<RcaRunRecord>(result.clone()) else {
        withhold_raw_evidence(result);
        return;
    };
    let projection = EvidenceProjection::new(
        org_id,
        &record.evidence,
        &record.unverified,
        &record.cited_calls,
    );
    projection
        .visibility(viewer)
        .await
        .apply(&mut record.evidence, &mut record.unverified);
    remove_hidden_record_copies(&mut record);
    record.strip_gaps_b5_metadata();
    replace_raw_evidence(result, &record);
}

fn merge_sources(all: &mut ResolvedSources, resolved: &ResolvedSources) {
    for stream in &resolved.streams {
        if !all.streams.contains(stream) {
            all.streams.push(stream.clone());
        }
    }
    for key in &resolved.cipher_keys {
        if !all.cipher_keys.contains(key) {
            all.cipher_keys.push(key.clone());
        }
    }
}

fn source_access(resolved: &ResolvedSources, denials: &[Denial]) -> ReplayAccess {
    let denied_streams = resolved
        .streams
        .iter()
        .filter(|stream| {
            denials
                .iter()
                .any(|denial| matches!(denial, Denial::Stream(denied) if denied == *stream))
        })
        .zip(1u32..)
        .map(|(_, slot)| ReplayDeniedStream {
            slot,
            reason: ReplayDenialReason::ReadDenied,
        })
        .collect::<Vec<_>>();
    let key_denied = resolved.cipher_keys.iter().any(|(_, key)| {
        denials
            .iter()
            .any(|denial| matches!(denial, Denial::CipherKey(denied) if denied == key))
    });
    if denied_streams.is_empty() && !key_denied {
        ReplayAccess::Allowed
    } else {
        ReplayAccess::Denied { denied_streams }
    }
}

fn is_replay_tool(tool: &str) -> bool {
    matches!(
        tool,
        "SearchSQL" | "ExtractPatterns" | "SearchAround" | "SearchValues" | "GetLatestTraces"
    ) || is_prometheus_tool(tool)
}

fn query_source(
    org_id: &str,
    tool: &str,
    stream_type: Option<&str>,
    target: &EvidenceTarget,
    incomplete: Option<bool>,
) -> Option<QuerySource> {
    match tool {
        "SearchSQL" | "ExtractPatterns" if incomplete == Some(false) => {
            let sql = target.sql.as_deref()?;
            if !authz::recorded_sql_sources_are_complete(org_id, sql) {
                return None;
            }
            Some(QuerySource::Sql {
                org_id: org_id.to_owned(),
                sql: sql.to_owned(),
                default_type: match tool {
                    "ExtractPatterns" => StreamType::Logs,
                    _ => stream_type.map(StreamType::from).unwrap_or_default(),
                },
            })
        }
        "GetLatestTraces" if incomplete != Some(true) => {
            let [name] = target.streams.as_slice() else {
                return None;
            };
            if let Some(filter) = target.filter.as_deref() {
                let sql = authz::trace_filter_replay_sql(name, filter);
                if !authz::recorded_sql_sources_are_complete(org_id, &sql) {
                    return None;
                }
                return Some(QuerySource::Sql {
                    org_id: org_id.to_owned(),
                    sql,
                    default_type: StreamType::Traces,
                });
            }
            Some(QuerySource::Stream {
                org_id: org_id.to_owned(),
                stream_type: StreamType::Traces,
                name: name.clone(),
            })
        }
        _ if is_prometheus_tool(tool) => Some(QuerySource::PromQl {
            org_id: org_id.to_owned(),
            query: target.promql.clone()?,
        }),
        _ => None,
    }
}

fn retain_recorded_query(item: &mut UnverifiedCitation) {
    if !item.replay_targets.iter().all(|attempt| {
        [
            attempt.target.sql.as_deref(),
            attempt.target.promql.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|query| query == item.query)
    }) {
        item.query.clear();
    }
}

fn remove_hidden_record_copies(record: &mut RcaRunRecord) {
    let mut hidden_numbers = HashSet::new();
    let mut hidden_calls = HashSet::new();
    let mut hidden_citations = HashSet::new();
    for entry in &record.evidence {
        if matches!(
            entry.replay_access,
            Some(ReplayAccess::Denied { .. } | ReplayAccess::Unavailable)
        ) {
            hidden_numbers.insert(entry.number);
            hidden_calls.insert(entry.call_id.as_str());
            hidden_citations.extend(entry.citations.iter().map(|citation| {
                (
                    citation.hypothesis_id.as_str(),
                    citation.evidence_id.as_str(),
                )
            }));
        }
    }
    hidden_citations.extend(
        record
            .unverified
            .iter()
            .map(|item| (item.hypothesis_id.as_str(), item.evidence_id.as_str())),
    );
    record
        .cited_calls
        .retain(|call| !hidden_calls.contains(call.call_id.as_str()));
    for hypothesis in &mut record.ledger.hypotheses {
        hypothesis
            .evidence
            .retain(|item| !hidden_citations.contains(&(hypothesis.id.as_str(), item.id.as_str())));
    }
    if let Some(verdict) = &mut record.verdict {
        verdict
            .evidence
            .retain(|entry| !hidden_numbers.contains(&entry.number));
    }
    if let Some(grade) = &mut record.grade {
        for item in &mut grade.unverified {
            if let Some(projected) = record.unverified.iter().find(|projected| {
                projected.hypothesis_id == item.hypothesis_id
                    && projected.evidence_id == item.evidence_id
            }) {
                item.query.clone_from(&projected.query);
            } else {
                item.redact();
            }
        }
    }
}

fn replace_raw_evidence(result: &mut Value, record: &RcaRunRecord) {
    let Ok(projected) = serde_json::to_value(record) else {
        withhold_raw_evidence(result);
        return;
    };
    for path in [
        "/evidence",
        "/unverified",
        "/cited_calls",
        "/ledger",
        "/grade/unverified",
        "/verdict/evidence",
    ] {
        if let (Some(value), Some(projected)) = (result.pointer_mut(path), projected.pointer(path))
        {
            value.clone_from(projected);
        }
    }
}

fn withhold_raw_evidence(result: &mut Value) {
    for path in [
        "/evidence",
        "/unverified",
        "/cited_calls",
        "/grade/unverified",
        "/verdict/evidence",
    ] {
        if let Some(value) = result.pointer_mut(path) {
            *value = Value::Array(Vec::new());
        }
    }
    if let Some(ledger) = result.as_object_mut() {
        ledger.remove("ledger");
    }
}

fn strip_raw_metadata(result: &mut Value) {
    let strip_citation = |citation: &mut Value| {
        remove_fields(citation, &["title", "explained_by", "capture"]);
        if let Some(scope) = citation.get_mut("claim_scope") {
            remove_fields(scope, &["env"]);
        }
    };
    for entry in raw_items(result, "/evidence") {
        remove_fields(entry, &["replay_access", "capture"]);
        raw_items(entry, "/citations").for_each(strip_citation);
    }
    for hypothesis in raw_items(result, "/ledger/hypotheses") {
        raw_items(hypothesis, "/evidence").for_each(strip_citation);
    }
    for path in ["/unverified", "/grade/unverified"] {
        for entry in raw_items(result, path) {
            remove_fields(entry, &["title", "description", "replay_targets"]);
        }
    }
    for call in raw_items(result, "/cited_calls") {
        remove_fields(call, &["replay_source_incomplete", "capture"]);
    }
}

fn raw_items<'a>(value: &'a mut Value, path: &str) -> impl Iterator<Item = &'a mut Value> {
    value
        .pointer_mut(path)
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
}

fn remove_fields(value: &mut Value, keys: &[&str]) {
    if let Some(object) = value.as_object_mut() {
        for key in keys {
            object.remove(*key);
        }
    }
}
