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

use std::{collections::HashMap, str::FromStr};

use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::{
    alerts::{
        incidents::{AlertKind, LinkKind},
        similarity::{SIMILAR_INCIDENT_LIMIT, reviewed_cause, reviewed_cause_text},
        what_changed::WhatChanged,
    },
    oncall::{EvidenceBundle, RcaContext},
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents, entity::alert_incidents::Model as Incident, incident_events,
        incident_links, rca_fence, rca_runs,
    },
};
use serde_json::Value;

use super::{
    rca_capabilities::rca_capabilities,
    what_changed::{self, ChangeScope, ChangeWindow},
};

pub enum IncidentContextPrincipal<'a> {
    Caller(&'a str),
    Run {
        user: Option<&'a str>,
        run_id: &'a str,
    },
}

struct ReviewedCause {
    incident_id: String,
    reviewed_at: i64,
    line: String,
}

pub async fn incident_context(
    org_id: &str,
    incident_id: &str,
    previous_analysis: Option<String>,
    evidence: Option<EvidenceBundle>,
    principal: IncidentContextPrincipal<'_>,
) -> RcaContext {
    let (change_principal, declared_principal, run_id) = match principal {
        IncidentContextPrincipal::Caller(user) => (Some(user), Some(user), None),
        IncidentContextPrincipal::Run { user, run_id } => (None, user, Some(run_id)),
    };
    let mut context = o2_enterprise::enterprise::alerts::rca_service::build_incident_context(
        org_id,
        incident_id,
        previous_analysis,
        evidence,
    )
    .await;
    context.declared_context = match super::incidents::declare::declared_rca_context(
        org_id,
        incident_id,
        declared_principal,
    )
    .await
    {
        Ok(declared) => declared,
        Err(error) => {
            log::warn!("[RCA] cannot read declared context for {org_id}/{incident_id}: {error}");
            None
        }
    };
    context.capabilities = Some(rca_capabilities(org_id));
    context.recent_changes =
        Some(incident_changes(org_id, incident_id, &context, change_principal).await);
    let mut allowed = history_allowed(org_id, incident_id, run_id).await;
    if allowed && incidents_v2_enabled() {
        let causes = match similar_causes(org_id, incident_id, run_id).await {
            Ok(Some(causes)) => causes,
            Ok(None) => {
                allowed = false;
                Vec::new()
            }
            Err(error) => {
                log::warn!("[RCA] cannot read similar causes of {org_id}/{incident_id}: {error}");
                Vec::new()
            }
        };
        if incidents_v2_enabled() {
            context.similar_causes = causes;
        }
    }
    context.history_reads_allowed = Some(allowed);
    if !allowed {
        context.past_causes.clear();
        context.similar_causes.clear();
        context.previous_analysis = None;
    }
    context
}

pub(super) async fn retain_dispatch_similar_causes(org: &str, incident: &str, context: &mut Value) {
    let Some(fields) = context.as_object_mut() else {
        return;
    };
    let Some(Value::Array(mut causes)) = fields.remove("similar_causes") else {
        return;
    };
    if causes.is_empty()
        || !incidents_v2_enabled()
        || fields.get("history_reads_allowed") != Some(&Value::Bool(true))
    {
        return;
    }
    let current = match current_reviewed_causes(org, incident).await {
        Ok(current) => current,
        Err(error) => {
            log::warn!("[RCA] cannot recheck similar causes for {org}/{incident}: {error}");
            return;
        }
    };
    causes.retain(|cause| {
        cause
            .as_str()
            .is_some_and(|line| current.iter().any(|valid| valid.as_str() == line))
    });
    if incidents_v2_enabled() && !causes.is_empty() {
        fields.insert("similar_causes".to_string(), Value::Array(causes));
    }
}

async fn history_allowed(org: &str, incident: &str, run_id: Option<&str>) -> bool {
    if !rca_fence::incident_history_allowed(org, incident).await {
        return false;
    }
    let Some(run_id) = run_id.filter(|_| incidents_v2_enabled()) else {
        return true;
    };
    match rca_runs::get_rw(org, run_id).await {
        Ok(Some(run)) => !run.fenced && !rca_fence::row_fenced(&run),
        Ok(None) => false,
        Err(error) => {
            log::warn!("[RCA] cannot check the fence for {org}/{run_id}: {error}");
            false
        }
    }
}

async fn history_allowed_now(org: &str, incident: &str, run_id: Option<&str>) -> bool {
    let Some(run_id) = run_id else {
        return rca_fence::incident_history_allowed(org, incident).await;
    };
    match rca_fence::record_history_read(org, run_id).await {
        Ok(allowed) => allowed,
        Err(error) => {
            log::warn!("[RCA] cannot record similar causes for {org}/{run_id}: {error}");
            false
        }
    }
}

async fn similar_causes(
    org: &str,
    incident: &str,
    run_id: Option<&str>,
) -> anyhow::Result<Option<Vec<String>>> {
    let causes = load_reviewed_causes(org, incident).await?;
    if causes.is_empty() {
        return Ok(Some(Vec::new()));
    }
    if !history_allowed_now(org, incident, run_id).await {
        return Ok(None);
    }
    Ok(Some(recheck_reviewed_causes(org, incident, causes).await?))
}

async fn current_reviewed_causes(org: &str, incident: &str) -> anyhow::Result<Vec<String>> {
    let causes = load_reviewed_causes(org, incident).await?;
    if causes.is_empty() {
        return Ok(Vec::new());
    }
    recheck_reviewed_causes(org, incident, causes).await
}

async fn load_reviewed_causes(org: &str, incident: &str) -> anyhow::Result<Vec<ReviewedCause>> {
    let conn = get_orm_client_rw().await;
    let links = incident_links::list_similarity_for(conn, org, incident).await?;
    let ids: Vec<_> = links
        .iter()
        .filter(|link| link.kind == LinkKind::Similar)
        .map(|link| link.related_incident_id.as_str())
        .collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows: HashMap<_, _> = alert_incidents::get_many_with(conn, org, &ids)
        .await?
        .into_iter()
        .filter(alert_incidents::is_similarity_eligible)
        .map(|row| (row.id.clone(), row))
        .collect();
    let mut causes = Vec::new();
    for id in ids {
        if let Some(row) = rows.get(id)
            && let Some(cause) = reviewed_cause_line(row).await?
        {
            causes.push(cause);
        }
        if causes.len() == SIMILAR_INCIDENT_LIMIT {
            break;
        }
    }
    Ok(causes)
}

async fn recheck_reviewed_causes(
    org: &str,
    incident: &str,
    causes: Vec<ReviewedCause>,
) -> anyhow::Result<Vec<String>> {
    let ids: Vec<_> = std::iter::once(incident)
        .chain(causes.iter().map(|cause| cause.incident_id.as_str()))
        .collect();
    let rows: HashMap<_, _> = alert_incidents::get_many_with(get_orm_client_rw().await, org, &ids)
        .await?
        .into_iter()
        .filter(alert_incidents::is_similarity_eligible)
        .map(|row| (row.id, row.cause_reviewed_at))
        .collect();
    if !rows.contains_key(incident) {
        return Ok(Vec::new());
    }
    Ok(causes
        .into_iter()
        .filter(|cause| rows.get(&cause.incident_id) == Some(&Some(cause.reviewed_at)))
        .map(|cause| cause.line)
        .collect())
}

async fn reviewed_cause_line(row: &Incident) -> anyhow::Result<Option<ReviewedCause>> {
    let Some(at) = row.cause_reviewed_at else {
        return Ok(None);
    };
    let Some(class) = reviewed_cause(Some(at), row.resolution_cause.as_deref()) else {
        return Ok(None);
    };
    let Some(date) = chrono::DateTime::from_timestamp_micros(row.first_alert_at) else {
        return Ok(None);
    };
    let events = incident_events::get_rw(&row.org_id, &row.id).await?;
    Ok(
        reviewed_cause_text(&events, at, class).map(|text| ReviewedCause {
            incident_id: row.id.clone(),
            reviewed_at: at,
            line: format!("{class}: {text} (INC {}, {})", row.id, date.date_naive()),
        }),
    )
}

async fn incident_changes(
    org_id: &str,
    incident_id: &str,
    context: &RcaContext,
    principal: Option<&str>,
) -> WhatChanged {
    let incident = match infra::table::alert_incidents::get_rw(org_id, incident_id).await {
        Ok(Some(incident)) => incident,
        Ok(None) => return unavailable_changes("incident not found"),
        Err(error) => {
            log::warn!("[RCA] cannot read change scope for {org_id}/{incident_id}: {error}");
            return unavailable_changes("incident lookup failed");
        }
    };
    // Context must use the same stream grants as this producer's tools.
    let principal = match change_principal(org_id, principal).await {
        Ok(principal) => principal,
        Err(error) => {
            log::warn!("[RCA] cannot read changes as the SRE account of {org_id}: {error}");
            return unavailable_changes("SRE agent credentials unavailable");
        }
    };
    let (Some(onset_us), Some(start_us)) = (context.impact_start_at, context.window_start_us)
    else {
        return unavailable_changes("impact window unavailable");
    };
    let evaluation_period_secs = evaluation_period_or_zero(
        org_id,
        incident_id,
        evaluation_period(org_id, incident_id).await,
    );
    let window = ChangeWindow {
        start_us,
        end_us: config::utils::time::now_micros(),
        onset_us,
        evaluation_period_secs,
    };
    what_changed::read(
        org_id,
        &principal,
        window,
        &context.affected_services,
        &ChangeScope::from_group_values(&incident.group_values),
    )
    .await
}

async fn change_principal(org_id: &str, principal: Option<&str>) -> anyhow::Result<String> {
    match principal {
        Some(principal) => Ok(principal.to_string()),
        None => crate::organization::get_sre_agent_credentials(org_id)
            .await
            .map(|(email, _)| email),
    }
}

async fn evaluation_period(org_id: &str, incident_id: &str) -> Result<i64, String> {
    let firings = infra::table::alert_incidents::get_incident_alerts_rw(incident_id)
        .await
        .map_err(|error| error.to_string())?;
    let Some(first) = firings.iter().min_by_key(|firing| firing.alert_fired_at) else {
        return Err("incident has no linked alerts".to_string());
    };
    if AlertKind::from_stored(&first.alert_kind) != AlertKind::Internal {
        return Err(format!(
            "{} alert {} is not local",
            first.alert_kind, first.alert_id
        ));
    }
    let id = match svix_ksuid::Ksuid::from_str(&first.alert_id) {
        Ok(id) => id,
        Err(error) => return Err(error.to_string()),
    };
    let alert = db::alerts::alert::get_by_id(infra::db::get_orm_client_rw().await, org_id, id)
        .await
        .map_err(|error| error.to_string())?;
    match alert {
        Some((_, alert)) => Ok(alert.trigger_condition.period.max(0).saturating_mul(60)),
        None => Err(format!("alert {} not found", first.alert_id)),
    }
}

fn evaluation_period_or_zero(org_id: &str, incident_id: &str, period: Result<i64, String>) -> i64 {
    match period {
        Ok(period) => period,
        Err(error) => {
            log::warn!(
                "[RCA] cannot read onset precision of {org_id}/{incident_id}, using 0 seconds: {error}"
            );
            0
        }
    }
}

fn unavailable_changes(reason: &str) -> WhatChanged {
    log::warn!("[RCA] change context unavailable: {reason}");
    let mut result = WhatChanged::default();
    result.coverage.unavailable_sources.push(reason.to_string());
    result
}

#[cfg(test)]
mod tests {
    use config::{
        meta::{
            alerts::{
                incidents::{IncidentEvent, IncidentEventType, LinkState},
                rca_runs::RunTrigger,
            },
            oncall::ResolutionCause,
        },
        utils::time::now_micros,
    };
    use infra::table::entity::{incident_links::Model as Link, rca_runs::ActiveModel as ActiveRun};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use sea_orm::{ActiveModelTrait, IntoActiveModel, Set};

    use super::*;
    use crate::alerts::rca_runs::tests::{add_incident, new_incident, s19_meta, start};

    #[tokio::test]
    async fn explicit_principal_does_not_require_sre_credentials() {
        assert_eq!(
            change_principal("org-without-sre-credentials", Some("caller@example.com"))
                .await
                .unwrap(),
            "caller@example.com"
        );
    }

    #[test]
    fn unavailable_evaluation_period_keeps_zero_precision() {
        for period in [
            Ok(0),
            Err("external alert is not local".to_string()),
            Err("autoobserve alert is not local".to_string()),
            Err("alert not found".to_string()),
            Err("invalid ksuid".to_string()),
            Err("database unavailable".to_string()),
        ] {
            assert_eq!(evaluation_period_or_zero("org", "incident", period), 0);
        }
        assert_eq!(evaluation_period_or_zero("org", "incident", Ok(120)), 120);
    }

    #[test]
    fn failed_context_reads_are_visible_in_change_coverage() {
        let changes = unavailable_changes("principal credentials unavailable");
        assert!(changes.changes.is_empty());
        assert_eq!(
            changes.coverage.unavailable_sources,
            ["principal credentials unavailable"]
        );
        assert!(!changes.coverage.detected_deploys);
        assert!(!changes.coverage.change_events);
    }

    #[test]
    fn incident_scope_keeps_environment_and_region_separate() {
        let dimensions =
            serde_json::json!({"service": "checkout", "env": "prod", "region": "west"});
        let scope = ChangeScope::from_group_values(&dimensions);
        assert_eq!(scope.env.as_deref(), Some("prod"));
        assert_eq!(scope.region.as_deref(), Some("west"));
        assert_eq!(
            ChangeScope::from_group_values(&serde_json::json!({})).env,
            None
        );
    }

    async fn postgres() -> bool {
        if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
            eprintln!("skipped: set ZO_META_STORE=postgres for s41 RCA database tests");
            return false;
        }
        s19_meta().await
    }

    async fn link_cause(
        org: &str,
        source: &str,
        kind: LinkKind,
        state: LinkState,
        reviewed: Option<&str>,
    ) -> Incident {
        let target = add_incident(org, None).await;
        let now = now_micros();
        let conn = get_orm_client_rw().await;
        let row = alert_incidents::get_rw(org, &target)
            .await
            .unwrap()
            .unwrap();
        let mut active = row.into_active_model();
        active.resolution_cause = Set(Some("dependency_failure".into()));
        active.resolution_note = Set(Some("This note was never reviewed".into()));
        if let Some(text) = reviewed {
            active.cause_reviewed_at = Set(Some(now));
            incident_events::append(
                org,
                &target,
                IncidentEvent {
                    timestamp: now,
                    seq: 0,
                    event_type: IncidentEventType::CauseReviewed {
                        cause_class: ResolutionCause::DependencyFailure,
                        cause_text: text.into(),
                        actor: "responder@example.test".into(),
                        transition_id: config::ider::generate(),
                    },
                },
            )
            .await
            .unwrap();
        }
        let target = active.update(conn).await.unwrap();
        incident_links::insert_suggested_in(
            conn,
            vec![Link {
                id: config::ider::generate(),
                org_id: org.into(),
                incident_id: source.into(),
                related_incident_id: target.id.clone(),
                kind: kind.as_str().into(),
                score: Some(0.8),
                reasons: r#"["same_fingerprint","services:1/1"]"#.into(),
                merge_record: None,
                source: "auto".into(),
                state: state.as_str().into(),
                created_by: "system".into(),
                created_at: now,
                updated_at: now,
                deleted_at: None,
            }],
        )
        .await
        .unwrap();
        target
    }

    #[tokio::test]
    async fn s41_similar_causes_reviewed_only() {
        if !postgres().await {
            return;
        }
        let (org, incident) = new_incident(None).await;
        let visible = link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Suggested,
            Some("The payment database became unavailable"),
        )
        .await;
        link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Suggested,
            None,
        )
        .await;
        link_cause(
            &org,
            &incident,
            LinkKind::Recurrence,
            LinkState::Suggested,
            Some("Recurrence only"),
        )
        .await;
        link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Dismissed,
            Some("Dismissed"),
        )
        .await;
        let case = link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Suggested,
            Some("Reclassified as a case"),
        )
        .await;
        alert_incidents::mark_security_case(&org, &case.id)
            .await
            .unwrap();
        let archived = link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Confirmed,
            Some("Archived"),
        )
        .await;
        let mut archived = archived.into_active_model();
        archived.archived_at = Set(Some(now_micros()));
        archived.update(get_orm_client_rw().await).await.unwrap();
        let merged = link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Suggested,
            Some("Merged away"),
        )
        .await;
        let mut merged = merged.into_active_model();
        merged.merged_into_id = Set(Some(visible.id.clone()));
        merged.update(get_orm_client_rw().await).await.unwrap();

        let context = with_incidents_v2(
            true,
            incident_context(
                &org,
                &incident,
                None,
                None,
                IncidentContextPrincipal::Caller("reader@example.test"),
            ),
        )
        .await;
        let date = chrono::DateTime::from_timestamp_micros(visible.first_alert_at)
            .unwrap()
            .date_naive();
        assert_eq!(
            context.similar_causes,
            [format!(
                "dependency_failure: The payment database became unavailable (INC {}, {date})",
                visible.id
            )]
        );
    }

    #[tokio::test]
    async fn s41_similar_causes_empty_for_fenced_and_case_runs() {
        if !postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            link_cause(
                &org,
                &incident,
                LinkKind::Similar,
                LinkState::Suggested,
                Some("Reviewed cause"),
            )
            .await;
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            let run = rca_runs::get_rw(&org, &run_id).await.unwrap().unwrap();
            let make_context = || {
                incident_context(
                    &org,
                    &incident,
                    None,
                    None,
                    IncidentContextPrincipal::Run {
                        user: None,
                        run_id: &run_id,
                    },
                )
            };
            assert_eq!(make_context().await.similar_causes.len(), 1);

            let mut fenced = ActiveRun::from(run.clone());
            fenced.fenced = Set(true);
            fenced.update(get_orm_client_rw().await).await.unwrap();
            let context = make_context().await;
            assert_eq!(context.history_reads_allowed, Some(false));
            assert!(context.similar_causes.is_empty());

            let mut unfenced = ActiveRun::from(run);
            unfenced.fenced = Set(false);
            unfenced.update(get_orm_client_rw().await).await.unwrap();
            alert_incidents::mark_security_case(&org, &incident)
                .await
                .unwrap();
            let context = make_context().await;
            assert_eq!(context.history_reads_allowed, Some(false));
            assert!(context.similar_causes.is_empty());
        })
        .await;
    }

    #[tokio::test]
    async fn s41_similar_causes_omit_target_reclassified_during_run_fence() {
        if !postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let target = link_cause(
                &org,
                &incident,
                LinkKind::Similar,
                LinkState::Suggested,
                Some("Reviewed cause"),
            )
            .await;
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            let barriers = infra::race::Barriers::new();
            barriers
                .arm("rca_fence.before_incident_lock", 2)
                .arm("rca_fence.after_run_lock", 2);
            let reclassify = async {
                barriers.wait("rca_fence.before_incident_lock").await;
                alert_incidents::mark_security_case(&org, &target.id)
                    .await
                    .unwrap();
                barriers.wait("rca_fence.after_run_lock").await;
            };
            let (causes, ()) = tokio::join!(
                barriers.run(similar_causes(&org, &incident, Some(&run_id))),
                reclassify,
            );
            barriers.assert_all_met();
            assert_eq!(causes.unwrap(), Some(Vec::new()));
        })
        .await;
    }

    #[tokio::test]
    async fn s41_dispatch_drops_similar_causes_that_became_ineligible() {
        if !postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let mut targets = Vec::new();
            for cause in ["Still eligible", "Reclassified", "Archived", "Merged"] {
                targets.push(
                    link_cause(
                        &org,
                        &incident,
                        LinkKind::Similar,
                        LinkState::Suggested,
                        Some(cause),
                    )
                    .await,
                );
            }
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            let initial = incident_context(
                &org,
                &incident,
                None,
                None,
                IncidentContextPrincipal::Run {
                    user: None,
                    run_id: &run_id,
                },
            )
            .await;
            assert_eq!(initial.similar_causes.len(), 4);
            let mut dispatched = serde_json::to_value(initial).unwrap();

            let [visible, case, archived, merged] = targets.try_into().unwrap();
            alert_incidents::mark_security_case(&org, &case.id)
                .await
                .unwrap();
            let db = get_orm_client_rw().await;
            let mut archived = archived.into_active_model();
            archived.archived_at = Set(Some(now_micros()));
            archived.update(db).await.unwrap();
            let mut merged = merged.into_active_model();
            merged.merged_into_id = Set(Some(visible.id.clone()));
            merged.update(db).await.unwrap();

            retain_dispatch_similar_causes(&org, &incident, &mut dispatched).await;
            assert_eq!(
                dispatched["similar_causes"],
                serde_json::json!([reviewed_cause_line(&visible).await.unwrap().unwrap().line])
            );
        })
        .await;
    }

    #[tokio::test]
    async fn s41_similar_causes_v2_off() {
        if !postgres().await {
            return;
        }
        let (org, incident) = new_incident(None).await;
        link_cause(
            &org,
            &incident,
            LinkKind::Similar,
            LinkState::Suggested,
            Some("Reviewed cause"),
        )
        .await;
        let context = || {
            incident_context(
                &org,
                &incident,
                None,
                None,
                IncidentContextPrincipal::Caller("reader@example.test"),
            )
        };
        assert_eq!(
            with_incidents_v2(true, context())
                .await
                .similar_causes
                .len(),
            1
        );
        assert!(
            with_incidents_v2(false, context())
                .await
                .similar_causes
                .is_empty()
        );
    }
}
