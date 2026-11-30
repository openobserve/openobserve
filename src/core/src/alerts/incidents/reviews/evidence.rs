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

use std::collections::{BTreeMap, HashMap, HashSet};

use config::{
    meta::alerts::reviews::{
        EvidenceItem, EvidenceRedaction, PublishedBody, Review, ReviewTimelineEntry, limit_evidence,
    },
    utils::time::now_micros,
};
use infra::table::entity::{alert_incidents::Model as Incident, incident_reviews::Model};
use sea_orm::DatabaseTransaction;
use serde::{Deserialize, Serialize};

use super::{Error, decode_optional, draft};

pub(super) struct Snapshot {
    items: Vec<EvidenceItem>,
    redactions: BTreeMap<String, EvidenceItem>,
}

impl Snapshot {
    pub(super) fn encode_publication(
        self,
        mut body: PublishedBody,
    ) -> Result<(String, String), Error> {
        let snapshot = serde_json::to_string(&self.items)?;
        redact_references(&mut body.timeline, &self.redactions);
        body.evidence_snapshot = self.items;
        let publication = serde_json::to_string(&StoredPublication {
            body,
            evidence_redactions: self.redactions,
        })?;
        Ok((snapshot, publication))
    }
}

#[derive(Deserialize, Serialize)]
struct StoredPublication {
    #[serde(flatten)]
    body: PublishedBody,
    // A removed citation can return in a later version.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    evidence_redactions: BTreeMap<String, EvidenceItem>,
}

pub(super) async fn hide_unreadable_evidence(org: &str, principal: &str, review: &mut Review) {
    let mut hidden = HashSet::new();
    let mut authorization = HashMap::new();
    for item in review.evidence_snapshot.iter_mut().flatten().chain(
        review
            .published_body
            .iter_mut()
            .flat_map(|body| &mut body.evidence_snapshot),
    ) {
        let readable = if let Some(readable) = authorization.get(&item.id) {
            *readable
        } else {
            let readable = can_read(org, principal, item).await;
            authorization.insert(item.id.clone(), readable);
            readable
        };
        if !readable {
            hidden.insert(item.id.clone());
            item.hide_query();
            item.result_summary = None;
        }
        item.stream_type = None;
        item.query_language = None;
    }
    if !hidden.is_empty() {
        let hide = |entry: &mut config::meta::alerts::reviews::ReviewTimelineEntry| {
            if entry
                .evidence_ref
                .as_ref()
                .is_some_and(|id| hidden.contains(id))
            {
                entry.text = "Query hidden".into();
            }
        };
        review.timeline.iter_mut().for_each(hide);
        if let Some(body) = &mut review.published_body {
            body.timeline.iter_mut().for_each(hide);
        }
    }
}

pub(super) async fn snapshot(
    txn: &DatabaseTransaction,
    incident: &Incident,
    row: &Model,
    review: &Review,
) -> Result<Snapshot, Error> {
    let previous = review.evidence_snapshot.as_deref().unwrap_or_default();
    let references = citations(review);
    let current = draft::snapshot_evidence(txn, incident, &references).await?;
    let redactions = stored_redactions(row, previous)?;
    let items = cited_items(&references, current, previous, &redactions);
    Ok(Snapshot { items, redactions })
}

pub(super) fn redacted_ids(row: &Model, review: &Review) -> Result<HashSet<String>, Error> {
    Ok(
        stored_redactions(row, review.evidence_snapshot.as_deref().unwrap_or_default())?
            .into_keys()
            .collect(),
    )
}

pub(super) fn redact(
    row: &mut Model,
    id: &str,
    principal: &str,
    reason: &str,
) -> Result<(), Error> {
    let mut snapshot: Vec<EvidenceItem> =
        decode_optional(row.evidence_snapshot.as_deref())?.unwrap_or_default();
    let mut published: StoredPublication =
        decode_optional(row.published_body.as_deref())?.ok_or(Error::NotFound)?;
    let item = snapshot
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or(Error::NotFound)?;
    let frozen = published
        .body
        .evidence_snapshot
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or_else(|| anyhow::anyhow!("Published evidence is missing from the frozen body"))?;
    let redaction = EvidenceRedaction {
        by: principal.to_owned(),
        reason: reason.to_owned(),
        at: now_micros(),
    };
    item.redact(redaction.clone());
    frozen.redact(redaction);
    published
        .evidence_redactions
        .insert(id.to_owned(), item.clone());
    let mut timeline: Vec<ReviewTimelineEntry> = serde_json::from_str(&row.timeline)?;
    redact_references(&mut timeline, &published.evidence_redactions);
    redact_references(&mut published.body.timeline, &published.evidence_redactions);
    row.timeline = serde_json::to_string(&timeline)?;
    row.evidence_snapshot = Some(serde_json::to_string(&snapshot)?);
    row.published_body = Some(serde_json::to_string(&published)?);
    Ok(())
}

fn stored_redactions(
    row: &Model,
    previous: &[EvidenceItem],
) -> Result<BTreeMap<String, EvidenceItem>, Error> {
    let publication: Option<StoredPublication> = decode_optional(row.published_body.as_deref())?;
    let mut redactions =
        publication.map_or_else(BTreeMap::new, |stored| stored.evidence_redactions);
    for item in previous.iter().filter(|item| item.redacted.is_some()) {
        redactions.insert(item.id.clone(), item.clone());
    }
    Ok(redactions)
}

fn cited_items(
    references: &[String],
    current: Vec<EvidenceItem>,
    previous: &[EvidenceItem],
    redactions: &BTreeMap<String, EvidenceItem>,
) -> Vec<EvidenceItem> {
    let mut current: HashMap<_, _> = current
        .into_iter()
        .map(|item| (item.id.clone(), item))
        .collect();
    limit_evidence(references.iter().filter_map(|id| {
        redactions
            .get(id)
            .cloned()
            .or_else(|| current.remove(id))
            .or_else(|| previous.iter().find(|item| item.id == *id).cloned())
    }))
}

fn redact_references(
    entries: &mut [ReviewTimelineEntry],
    redactions: &BTreeMap<String, EvidenceItem>,
) {
    for entry in entries {
        if entry
            .evidence_ref
            .as_ref()
            .is_some_and(|id| redactions.contains_key(id))
        {
            entry.text = "Evidence redacted".into();
        }
    }
}

#[cfg(feature = "enterprise")]
async fn can_read(org: &str, principal: &str, item: &EvidenceItem) -> bool {
    use config::meta::alerts::reviews::EvidenceQueryLanguage;

    use crate::authz::{QuerySource, authorize_query_sources};

    if item.redacted.is_some() || (item.query.is_none() && item.streams.is_empty()) {
        return true;
    }
    let Some(stream_type) = item.stream_type else {
        return false;
    };
    let mut sources: Vec<_> = item
        .streams
        .iter()
        .map(|name| QuerySource::Stream {
            org_id: org.to_owned(),
            stream_type,
            name: name.clone(),
        })
        .collect();
    if let Some(query) = &item.query {
        match item.query_language {
            Some(EvidenceQueryLanguage::Sql) => sources.push(QuerySource::Sql {
                org_id: org.to_owned(),
                sql: query.clone(),
                default_type: stream_type,
            }),
            Some(EvidenceQueryLanguage::Promql) => sources.push(QuerySource::PromQl {
                org_id: org.to_owned(),
                query: query.clone(),
            }),
            Some(EvidenceQueryLanguage::Filter) if !sources.is_empty() => {}
            _ => return false,
        }
    }
    authorize_query_sources(principal, &sources).await.is_ok()
}

#[cfg(not(feature = "enterprise"))]
async fn can_read(_org: &str, _principal: &str, item: &EvidenceItem) -> bool {
    item.query.is_none() && item.streams.is_empty()
}

fn citations(review: &Review) -> Vec<String> {
    let sections = &review.sections;
    let text = [
        review.leadership_summary.as_str(),
        review.body.as_str(),
        sections.impact.as_str(),
        sections.trigger.as_str(),
        sections.went_well.as_str(),
        sections.hard.as_str(),
        sections.open_questions.as_str(),
        sections.addendum.as_deref().unwrap_or_default(),
        review.customer_statement.as_deref().unwrap_or_default(),
    ]
    .into_iter()
    .chain(
        sections
            .contributing
            .iter()
            .chain(&sections.ruled_out)
            .map(String::as_str),
    );
    let from_text = text.flat_map(|text| {
        text.split(|ch: char| !ch.is_ascii_alphanumeric() && !matches!(ch, ':' | '_' | '-'))
            .filter(|token| {
                token.split_once(':').is_some_and(|(run, id)| {
                    run.len() == 27
                        && run.bytes().all(|byte| byte.is_ascii_alphanumeric())
                        && !id.is_empty()
                })
            })
    });
    let from_timeline = review
        .timeline
        .iter()
        .filter_map(|entry| entry.evidence_ref.as_deref());
    let mut seen = HashSet::new();
    from_timeline
        .chain(from_text)
        .filter(|id| seen.insert(*id))
        .map(str::to_owned)
        .collect()
}
