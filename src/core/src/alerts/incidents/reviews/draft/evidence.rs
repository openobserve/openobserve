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

use config::meta::{
    alerts::reviews::{EvidenceItem, EvidenceQueryLanguage, MAX_EVIDENCE_ITEMS},
    oncall::{
        confidence::SignalClass,
        rca_run::{EvidenceEntry, RcaRunRecord},
    },
    stream::StreamType,
};
use infra::table::{
    entity::{
        alert_incidents::Model as Incident,
        rca_runs::{Column, Entity, Model},
    },
    rca_fence, rca_runs,
};
#[cfg(feature = "enterprise")]
use infra::{db::get_orm_client_rw, table::alert_incidents};
use sea_orm::{ColumnTrait, Condition, ConnectionTrait, DbErr, EntityTrait, QueryFilter};
#[cfg(feature = "enterprise")]
use sea_orm::{QueryOrder, QuerySelect, TransactionTrait};
use serde_json::Value;

const RUN_SCAN_LIMIT: u64 = 200;

pub(super) struct Record {
    pub run: Model,
    pub result: RcaRunRecord,
}

#[cfg(feature = "enterprise")]
pub(super) async fn read_for_draft(
    org: &str,
    incident_id: &str,
) -> anyhow::Result<(Incident, Vec<Record>)> {
    let txn = get_orm_client_rw().await.begin().await?;
    // Reclassification uses this lock to change the marker and fence runs together.
    let incident = alert_incidents::get_locked(&txn, org, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident no longer exists"))?;
    let runs = own_runs(&incident)
        .filter(Column::Fenced.eq(false))
        .order_by_desc(Column::StartedAt)
        .order_by_desc(Column::RunId)
        .limit(RUN_SCAN_LIMIT)
        .all(&txn)
        .await?;
    txn.commit().await?;
    let records = decode_records(
        runs.into_iter()
            .filter(|run| eligible_for_draft(run, &incident)),
    );
    Ok((incident, records))
}

pub(super) async fn snapshot(
    db: &impl ConnectionTrait,
    incident: &Incident,
    references: &[String],
) -> Result<Vec<EvidenceItem>, DbErr> {
    let cited: Vec<_> = references
        .iter()
        .filter_map(|id| {
            let (run_id, number) = id.rsplit_once(':')?;
            Some((run_id, number.parse::<u32>().ok()?))
        })
        .take(RUN_SCAN_LIMIT as usize)
        .collect();
    if cited.is_empty() {
        return Ok(Vec::new());
    }
    let runs = own_runs(incident)
        .filter(Column::RunId.is_in(cited.iter().map(|(run_id, _)| *run_id)))
        .all(db)
        .await?;
    let records = decode_records(runs.into_iter().filter(|run| eligible(run, incident)));

    let mut snapshot = Vec::new();
    for (id, number) in cited {
        if snapshot.len() == MAX_EVIDENCE_ITEMS {
            break;
        }
        let item = records
            .iter()
            .find(|record| record.run.run_id == id)
            .and_then(|record| {
                record
                    .result
                    .evidence
                    .iter()
                    .find(|entry| entry.number == number)
                    .and_then(|entry| project(record, entry))
            });
        if let Some(item) = item
            && !snapshot
                .iter()
                .any(|known: &EvidenceItem| known.id == item.id)
        {
            snapshot.push(item);
        }
    }
    Ok(snapshot)
}

pub(super) fn project(record: &Record, entry: &EvidenceEntry) -> Option<EvidenceItem> {
    if entry.ids.is_empty() {
        return None;
    }
    let id = format!("{}:{}", record.run.run_id, entry.number);
    let target = &entry.link;
    let call = record
        .result
        .cited_calls
        .iter()
        .find(|call| call.call_id == entry.call_id);
    let query = target
        .sql
        .as_ref()
        .or(target.promql.as_ref())
        .or(target.filter.as_ref());
    let query_language = if target.sql.is_some() {
        Some(EvidenceQueryLanguage::Sql)
    } else if target.promql.is_some() {
        Some(EvidenceQueryLanguage::Promql)
    } else if target.filter.is_some() {
        Some(EvidenceQueryLanguage::Filter)
    } else {
        None
    };
    let known_start = call.map_or(record.run.started_at, |call| call.started_at_us);
    let duration_ms = i64::try_from(entry.duration_ms).ok();
    let known_end =
        known_start.saturating_add(duration_ms.unwrap_or_default().saturating_mul(1000));
    Some(EvidenceItem {
        id,
        query: query.cloned(),
        streams: target.streams.clone(),
        start_us: target.start_us.unwrap_or(known_start),
        end_us: target.end_us.unwrap_or(known_end),
        result_summary: (!entry.result_summary.is_empty())
            .then(|| Value::String(entry.result_summary.clone())),
        duration_ms,
        redacted: None,
        stream_type: stream_type(
            call.and_then(|call| call.stream_type.as_deref()),
            target.signal,
        ),
        query_language,
    })
}

fn own_runs(incident: &Incident) -> sea_orm::Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(&incident.org_id))
        .filter(Column::Result.is_not_null())
        .filter(
            Condition::any()
                .add(
                    Condition::all()
                        .add(Column::SubjectType.eq("incident"))
                        .add(Column::SubjectId.eq(&incident.id)),
                )
                .add(
                    Condition::all()
                        .add(Column::SubjectType.eq("alert"))
                        .add(Column::IncidentId.eq(&incident.id)),
                ),
        )
}

fn decode_records(runs: impl IntoIterator<Item = Model>) -> Vec<Record> {
    runs.into_iter()
        .filter_map(|run| {
            let result = rca_runs::decode(run.result.as_deref())?;
            Some(Record { run, result })
        })
        .collect()
}

fn stream_type(raw: Option<&str>, signal: SignalClass) -> Option<StreamType> {
    if let Some(raw) = raw {
        return serde_json::from_value(Value::String(raw.to_ascii_lowercase())).ok();
    }
    match signal {
        SignalClass::Logs => Some(StreamType::Logs),
        SignalClass::Metrics => Some(StreamType::Metrics),
        SignalClass::Traces => Some(StreamType::Traces),
        _ => None,
    }
}

#[cfg(any(feature = "enterprise", test))]
fn eligible_for_draft(run: &Model, incident: &Incident) -> bool {
    !run.fenced && !rca_fence::read_history(run) && eligible(run, incident)
}

fn eligible(run: &Model, incident: &Incident) -> bool {
    let own_subject = match run.subject_type.as_str() {
        "incident" => run.subject_id == incident.id,
        "alert" => run.incident_id.as_deref() == Some(incident.id.as_str()),
        _ => false,
    };
    own_subject
        && run.org_id == incident.org_id
        && !rca_fence::row_fenced(run)
        && !rca_fence::predicate(
            rca_fence::read_history(run),
            run.fenced,
            incident.security_case,
        )
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::rca_runs::RunError;

    use super::*;

    #[test]
    fn draft_excludes_history_consumers_and_fenced_runs_for_incidents_and_cases() {
        let mut incident = Incident {
            id: "own".into(),
            org_id: "org".into(),
            ..Default::default()
        };
        for security_case in [false, true] {
            incident.security_case = security_case;
            let mut run = own_run();
            for context in [
                None,
                Some("invalid"),
                Some(r#"{"history_read":true}"#),
                Some(r#"{"history_read":false,"history_injected":true}"#),
                Some(r#"{"history_read":false,"past_causes":[{}]}"#),
            ] {
                run.context_used = context.map(str::to_owned);
                assert!(!eligible_for_draft(&run, &incident));
            }
            run.context_used = Some(r#"{"history_read":false}"#.into());
            assert!(eligible_for_draft(&run, &incident));
            run.fenced = true;
            assert!(!eligible_for_draft(&run, &incident));
        }
    }

    #[tokio::test]
    async fn snapshot_without_citations_skips_database_reads() {
        let db = sea_orm::DatabaseConnection::Disconnected;
        let items = snapshot(&db, &Incident::default(), &[]).await.unwrap();
        assert!(items.is_empty());
    }

    #[test]
    fn only_local_unfenced_incident_and_linked_alert_runs_can_contribute() {
        let mut incident = Incident {
            id: "own".into(),
            org_id: "org".into(),
            ..Default::default()
        };
        let mut run = own_run();
        assert!(eligible(&run, &incident));
        run.subject_id = "other".into();
        assert!(!eligible(&run, &incident));
        run.subject_type = "alert".into();
        assert!(eligible(&run, &incident));
        run.org_id = "other".into();
        assert!(!eligible(&run, &incident));
        run.org_id = "org".into();
        run.fenced = true;
        assert!(!eligible(&run, &incident));
        run.fenced = false;
        run.state = "failed".into();
        run.error = Some(
            serde_json::to_string(&RunError {
                code: rca_fence::RECLASSIFIED_ERROR_CODE.into(),
                reason: String::new(),
                details: None,
                trigger_type: None,
                turn_limit: None,
            })
            .unwrap(),
        );
        assert!(!eligible(&run, &incident));
        run.error = None;
        incident.security_case = true;
        assert!(!eligible(&run, &incident));
        run.context_used = Some(r#"{"history_read":false}"#.into());
        assert!(eligible(&run, &incident));
    }

    fn own_run() -> Model {
        Model {
            run_id: "run".into(),
            org_id: "org".into(),
            subject_type: "incident".into(),
            subject_id: "own".into(),
            incident_id: Some("own".into()),
            trigger: "manual".into(),
            mode: "fresh".into(),
            started_by: "system".into(),
            guidance: None,
            state: "completed".into(),
            started_at: 1,
            updated_at: 2,
            ended_at: Some(2),
            cancelled_by: None,
            outcome: None,
            confidence: None,
            report: None,
            result: None,
            error: None,
            session_id: None,
            stats: None,
            stage: None,
            stage_index: None,
            context_used: None,
            continuations: 0,
            oncall_subjects: None,
            input_deadline_at: None,
            pending_question_id: None,
            questions_asked: 0,
            deadline_closed_at: None,
            run_number: None,
            fenced: false,
        }
    }
}
