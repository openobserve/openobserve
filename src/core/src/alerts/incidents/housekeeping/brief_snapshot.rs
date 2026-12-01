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

use std::{collections::HashSet, sync::LazyLock};

use config::{
    meta::{oncall::rca_run::RcaRunRecord, triggers::Trigger},
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, ArchivedIncident, BriefSnapshot, ImpactSource},
        entity::alert_incidents::Model as Incident,
        incident_events, rca_fence, rca_runs,
    },
};
use regex::Regex;

use super::super::brief_impact;
use crate::alerts::brief_types;

const MAX_SNAPSHOT_CHARS: usize = 256;
static CAUSE_WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[\w-]+(?:\.[\w-]+)*").expect("valid cause token pattern"));

pub(super) async fn run(trigger: &Trigger, id: &str) -> anyhow::Result<()> {
    let org = &trigger.org;
    if let Some(seq) = incident_events::due_snapshot_seq(org, id, now_micros()).await?
        && let Some(row) = alert_incidents::get_rw(org, id).await?
        && ArchivedIncident::check(&row).is_ok()
    {
        snapshot(&row, seq).await?;
    }
    incident_events::finish_snapshot(trigger, id).await?;
    Ok(())
}

pub(super) async fn retry(trigger: &Trigger, error: &anyhow::Error) -> anyhow::Result<()> {
    log::warn!(
        "[INCIDENT SNAPSHOT] {}/{}: {error:#}",
        trigger.org,
        trigger.module_key
    );
    infra::scheduler::rearm_claim_in_transaction(
        get_orm_client_rw().await,
        trigger.id,
        trigger.claim_epoch,
        now_micros().saturating_add(super::MINUTE),
    )
    .await?;
    Ok(())
}

async fn snapshot(row: &Incident, seq: i64) -> anyhow::Result<()> {
    let plan = brief_impact::plan_for_snapshot(row).await?;
    let (headline, source) = match plan.read_headline(now_micros()).await? {
        Some((value, source)) => (Some(format_headline(value)), snapshot_source(source)),
        None => (None, ImpactSource::Declared),
    };
    let cause = cause_line(row).await?;
    alert_incidents::set_impact_snapshot(
        &row.org_id,
        &row.id,
        BriefSnapshot {
            headline: headline.as_deref(),
            cause_line: cause.as_deref(),
            expected_seq: seq,
            security_case: row.security_case,
        },
        source,
    )
    .await?;
    Ok(())
}

fn format_headline(value: f64) -> String {
    let decimal = value.to_string();
    if decimal.len() <= MAX_SNAPSHOT_CHARS {
        decimal
    } else {
        format!("{value:e}")
    }
}

fn snapshot_source(source: brief_types::ImpactSource) -> ImpactSource {
    match source {
        brief_types::ImpactSource::Slo { .. } => ImpactSource::Slo,
        brief_types::ImpactSource::Alert => ImpactSource::Alert,
        brief_types::ImpactSource::TracesRed { .. } => ImpactSource::TracesRed,
    }
}

async fn cause_line(row: &Incident) -> anyhow::Result<Option<String>> {
    let Some(run) = rca_runs::newest_completed_for_incident_rw(&row.org_id, &row.id).await? else {
        return Ok(None);
    };
    if rca_fence::row_fenced(&run) || (row.security_case && rca_fence::read_history(&run)) {
        return Ok(None);
    }
    let Some(raw) = &run.result else {
        return Ok(None);
    };
    let record: RcaRunRecord = serde_json::from_str(raw)?;
    let Some(verdict) = record.verdict else {
        return Ok(None);
    };
    let cause = verdict
        .probable_cause
        .lines()
        .next()
        .unwrap_or_default()
        .trim();
    if cause.is_empty() {
        return Ok(None);
    }
    let streams = db::schema::list(&row.org_id, None, false)
        .await?
        .into_iter()
        .map(|schema| schema.stream_name.to_lowercase())
        .chain(
            record
                .evidence
                .iter()
                .flat_map(|entry| &entry.link.streams)
                .map(|name| name.to_lowercase()),
        )
        .collect::<HashSet<_>>();
    let band = record.grade.map_or(verdict.confidence, |grade| grade.band);
    Ok(Some(format_cause(cause, band.as_str(), &streams)))
}

fn format_cause(cause: &str, band: &str, streams: &HashSet<String>) -> String {
    let safe = CAUSE_WORD.replace_all(cause, |captures: &regex::Captures<'_>| {
        let word = &captures[0];
        if streams.contains(&word.to_lowercase()) {
            "telemetry".to_owned()
        } else {
            word.to_owned()
        }
    });
    let suffix = format!(" · {band}");
    let prefix: String = safe
        .chars()
        .take(MAX_SNAPSHOT_CHARS.saturating_sub(suffix.chars().count()))
        .collect();
    format!("{}{suffix}", prefix.trim_end())
}

#[cfg(test)]
pub(super) mod tests {
    use config::meta::{alerts::housekeeping::HousekeepingKind, triggers::TriggerModule};
    use infra::scheduler;
    use o2_enterprise::enterprise::common::config::{incidents_v2_enabled, with_incidents_v2};

    use super::*;
    use crate::alerts::incidents::{
        declare::tests::{declare_with_context_for_test, initialize_meta_store},
        housekeeping,
    };

    const ACTOR: &str = "responder@example.test";

    tokio::task_local! {
        static SNAPSHOT_PRODUCER: ();
    }

    pub(in crate::alerts::incidents::housekeeping) async fn postgres() -> bool {
        if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
            eprintln!("skipped: set ZO_META_STORE=postgres for s38 database tests");
            return false;
        }
        if !initialize_meta_store().await {
            return false;
        }
        incident_events::install_snapshot_gate(|| {
            SNAPSHOT_PRODUCER.try_with(|_| ()).is_ok() && incidents_v2_enabled()
        });
        true
    }

    pub(in crate::alerts::incidents::housekeeping) async fn declared() -> (String, String) {
        let (org, id, _) = SNAPSHOT_PRODUCER
            .scope((), declare_with_context_for_test())
            .await;
        (org, id)
    }

    #[tokio::test]
    async fn s38_snapshot_skips_archived_incident() {
        if !postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, id) = declared().await;
            let trigger = armed_snapshot(&org, &id).await;
            alert_incidents::set_impact_snapshot(&org, &id, "18", ImpactSource::Alert)
                .await
                .unwrap();
            alert_incidents::update_status(&org, &id, "resolved")
                .await
                .unwrap();
            alert_incidents::archive(&org, &id, ACTOR).await.unwrap();

            housekeeping::with_enabled(housekeeping::handle(&trigger))
                .await
                .unwrap();

            let archived = alert_incidents::get_rw(&org, &id).await.unwrap().unwrap();
            assert_eq!(archived.impact_headline.as_deref(), Some("18"));
            assert_eq!(archived.impact_source.as_deref(), Some("alert"));
            assert!(archived.cause_line.is_none());
        })
        .await;
    }

    #[tokio::test]
    async fn s38_snapshot_row_is_deleted_when_v2_off() {
        if !postgres().await {
            return;
        }
        let (org, id) = with_incidents_v2(true, declared()).await;
        let trigger = armed_snapshot(&org, &id).await;
        with_incidents_v2(false, housekeeping::handle(&trigger))
            .await
            .unwrap();
        assert!(
            scheduler::get(&org, trigger.module, &trigger.module_key)
                .await
                .is_err()
        );
        let row = alert_incidents::get_rw(&org, &id).await.unwrap().unwrap();
        assert!(row.impact_headline.is_none());
        assert!(row.impact_source.is_none());
        assert!(row.cause_line.is_none());
    }

    #[tokio::test]
    async fn s38_snapshot_fence_survives_recreating_the_trigger() {
        use config::meta::alerts::incidents::IncidentEvent;

        if !postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, id) = declared().await;
            let trigger = armed_snapshot(&org, &id).await;
            let seq = incident_events::seq_with(get_orm_client_rw().await, &org, &id)
                .await
                .unwrap();
            let write = async |expected_seq, headline: &str| {
                alert_incidents::set_impact_snapshot(
                    &org,
                    &id,
                    BriefSnapshot {
                        headline: Some(headline),
                        cause_line: None,
                        expected_seq,
                        security_case: false,
                    },
                    ImpactSource::Alert,
                )
                .await
                .unwrap()
            };
            let now = now_micros();
            assert!(write(seq, "18").await);
            scheduler::delete(&org, trigger.module.clone(), &trigger.module_key)
                .await
                .unwrap();
            scheduler::push(Trigger {
                next_run_at: now,
                data: String::new(),
                ..trigger
            })
            .await
            .unwrap();
            assert!(!write(seq, "19").await);

            incident_events::append(&org, &id, IncidentEvent::comment(ACTOR, "new fact"))
                .await
                .unwrap();
            let next_seq = incident_events::seq_with(get_orm_client_rw().await, &org, &id)
                .await
                .unwrap();
            assert!(next_seq > seq);
            assert!(!write(next_seq, "20").await);
            assert_eq!(
                incident_events::due_snapshot_seq(&org, &id, now + 2 * super::super::MINUTE)
                    .await
                    .unwrap(),
                Some(next_seq)
            );
            let row = alert_incidents::get_rw(&org, &id).await.unwrap().unwrap();
            assert_eq!(row.impact_headline.as_deref(), Some("18"));
        })
        .await;
    }

    #[test]
    fn s38_cause_snapshot_hides_stream_names_and_keeps_confidence() {
        let streams = HashSet::from([String::from("payment.errors")]);
        let description = format!("Timeouts in Payment.Errors {}", "é".repeat(256));
        let result = format_cause(&description, "medium", &streams);
        assert!(result.starts_with("Timeouts in telemetry"));
        assert!(result.ends_with(" · medium"));
        assert_eq!(result.chars().count(), MAX_SNAPSHOT_CHARS);
    }

    async fn armed_snapshot(org: &str, id: &str) -> Trigger {
        scheduler::get(
            org,
            TriggerModule::IncidentHousekeeping,
            &HousekeepingKind::BriefSnapshot(id.to_owned()).key(),
        )
        .await
        .unwrap()
    }
}
