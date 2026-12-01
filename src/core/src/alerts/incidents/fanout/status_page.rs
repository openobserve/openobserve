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

#[cfg(any(feature = "enterprise", test))]
use config::meta::alerts::incidents::ActivityKind;
#[cfg(feature = "enterprise")]
use config::meta::{
    alerts::incidents::{ActivitySnapshot, IncidentSeverity},
    status_pages::NoticeUpdateRequest,
    system_settings::{StatusPageMode, StatusPageSettings},
};
use infra::table::entity::incident_activity::Model;
#[cfg(feature = "enterprise")]
use infra::{
    db::get_orm_client_rw,
    table::incident_status_posts::{self, ActivityPosition},
};

#[cfg(feature = "enterprise")]
use super::super::status_page::{self as core, Error};

#[cfg(any(feature = "enterprise", test))]
const REOPEN_WINDOW_US: i64 = 24 * 60 * 60 * 1_000_000;

#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, PartialEq, Eq)]
enum Action {
    Verify,
    Resolve { at: i64, rule: &'static str },
    Reopen { relapse: bool },
}

#[cfg(not(feature = "enterprise"))]
pub(super) async fn send(_org: &str, _rows: &[Model]) -> anyhow::Result<()> {
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(super) async fn send(org: &str, rows: &[Model]) -> anyhow::Result<()> {
    let Some(first) = rows.first() else {
        return Ok(());
    };
    if !common::meta::incidents_v2::incidents_v2_enabled() || !core::notice_entitled() {
        return Ok(());
    }
    let db = get_orm_client_rw().await;
    let mut auto = None;
    if incident_status_posts::list(db, org, &first.incident_id)
        .await?
        .is_empty()
    {
        let settings = core::load_settings(org).await?;
        if settings.mode != StatusPageMode::Auto || settings.page_id.is_none() {
            return Ok(());
        }
        auto = Some(settings);
    }
    for row in rows {
        let snapshot: ActivitySnapshot = serde_json::from_str(&row.snapshot)?;
        if snapshot.security_case {
            continue;
        }
        let activity = ActivityPosition {
            id: &row.id,
            n: row.n,
        };
        if let Some(settings) = &auto {
            match auto_publish(org, row, activity, &snapshot, settings).await {
                Ok(true) => auto = None,
                Ok(false) => {}
                Err(error) => skip_unavailable(Err(error))?,
            }
            continue;
        }
        let outcome = match row.kind.as_str() {
            "fix_applied" => ActivityKind::FixApplied,
            "recovery_held" => ActivityKind::RecoveryHeld,
            "resolved" => ActivityKind::Resolved,
            "recovery_relapsed" => ActivityKind::RecoveryRelapsed,
            "reopened" => ActivityKind::Reopened,
            _ => continue,
        };
        for post in incident_status_posts::list(db, org, &row.incident_id).await? {
            let Some(action) = decide(
                outcome,
                &post.state,
                post.resolve_rule.as_deref(),
                post.updated_at,
                snapshot.phase == "resolved",
                snapshot.measured_recovery_end_us,
                row.occurred_at,
            ) else {
                continue;
            };
            if incident_status_posts::activity_applied(db, &post, activity).await? {
                continue;
            }
            let at = row.occurred_at;
            let result = match action {
                Action::Verify => core::verify(&post, activity, at).await,
                Action::Resolve { at: end, rule } => {
                    core::resolve_measured(&post, activity, at, end, rule).await
                }
                Action::Reopen { relapse } => {
                    let update = relapse.then(|| NoticeUpdateRequest {
                        body: relapse_text(at),
                    });
                    core::reopen(&post, activity, at, update).await
                }
            };
            skip_unavailable(result)?;
        }
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn auto_publish(
    org: &str,
    row: &Model,
    activity: ActivityPosition<'_>,
    snapshot: &ActivitySnapshot,
    settings: &StatusPageSettings,
) -> Result<bool, Error> {
    let Some(page) = settings.page_id.as_deref() else {
        return Ok(false);
    };
    let severity: IncidentSeverity = snapshot.severity.parse().map_err(anyhow::Error::msg)?;
    if !settings.auto_severities.contains(&severity) {
        return Ok(false);
    }
    let preview = core::preview_for(org, page, settings, &snapshot.services, severity).await?;
    if preview.components.is_empty() {
        return Ok(false);
    }
    core::publish_automatically(
        org,
        &row.incident_id,
        preview.into_request(),
        activity,
        severity,
        row.occurred_at,
    )
    .await?;
    Ok(true)
}

#[cfg(feature = "enterprise")]
fn skip_unavailable(result: Result<(), Error>) -> anyhow::Result<()> {
    match result {
        Ok(()) | Err(Error::NotFound(_) | Error::Forbidden(_) | Error::Conflict(_)) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[cfg(feature = "enterprise")]
fn relapse_text(at: i64) -> String {
    if let Some(time) = chrono::DateTime::from_timestamp_micros(at) {
        return format!("Errors returned at {}", time.format("%H:%M"));
    }
    "Errors returned".to_owned()
}

#[cfg(any(feature = "enterprise", test))]
fn decide(
    kind: ActivityKind,
    post_state: &str,
    resolve_rule: Option<&str>,
    post_updated_at: i64,
    incident_resolved: bool,
    measured_end: Option<i64>,
    at: i64,
) -> Option<Action> {
    let open = matches!(post_state, "active" | "verifying");
    match kind {
        ActivityKind::FixApplied if open => Some(Action::Verify),
        ActivityKind::RecoveryHeld if open && !incident_resolved => {
            measured_end.map(|at| Action::Resolve { at, rule: "held" })
        }
        ActivityKind::Resolved if open => measured_end.map(|at| Action::Resolve {
            at,
            rule: "verified_at_resolve",
        }),
        ActivityKind::RecoveryRelapsed
            if post_state == "resolved" && resolve_rule == Some("held") =>
        {
            Some(Action::Reopen { relapse: true })
        }
        ActivityKind::Reopened
            if post_state == "resolved"
                && resolve_rule.is_some()
                && (0..=REOPEN_WINDOW_US).contains(&at.saturating_sub(post_updated_at)) =>
        {
            Some(Action::Reopen { relapse: false })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    use config::{
        ider,
        meta::{
            alerts::incidents::{IncidentEvent, IncidentEventType},
            autoresolve::{RunState, StepResultInput, StepState},
            status_pages::{CreatePageRequest, Impact},
        },
        utils::{delegation::RunTurn, time::now_micros},
    };
    #[cfg(feature = "enterprise")]
    use infra::table::{
        alert_incidents,
        autoresolve_runs::{RunPatch, set_state_with},
        autoresolve_steps,
        entity::{alert_incidents::Model as Incident, status_page_components},
        incident_activity, incident_events, status_pages,
    };
    #[cfg(feature = "enterprise")]
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    #[cfg(feature = "enterprise")]
    use sea_orm::{ActiveModelTrait, Set, TransactionTrait};
    #[cfg(feature = "enterprise")]
    use serde_json::json;

    use super::*;
    #[cfg(feature = "enterprise")]
    use crate::{
        alerts::incidents::{declare::tests::initialize_meta_store, housekeeping::v2_enabled},
        autoresolve::{
            record_run_with,
            test_support::{new_run, new_step},
            transition_with,
        },
    };

    #[cfg(feature = "enterprise")]
    const APPROVER: &str = "status-ordering-approver@example.test";
    #[cfg(feature = "enterprise")]
    const TOOL: &str = "private_restart";
    #[cfg(feature = "enterprise")]
    const CONNECTION: &str = "private_connection";

    #[test]
    fn checks_must_pass_before_the_notice_resolves() {
        use ActivityKind::{RecoveryHeld, Resolved};

        assert_eq!(decide(Resolved, "active", None, 2, true, None, 7), None);
        assert_eq!(
            decide(Resolved, "verifying", None, 2, true, Some(4), 7),
            Some(Action::Resolve {
                at: 4,
                rule: "verified_at_resolve"
            })
        );
        assert_eq!(
            decide(RecoveryHeld, "active", None, 2, true, Some(4), 7),
            None
        );
        assert_eq!(
            decide(RecoveryHeld, "active", None, 2, false, Some(4), 7),
            Some(Action::Resolve {
                at: 4,
                rule: "held"
            })
        );
    }

    #[test]
    fn relapses_and_incident_reopens_have_distinct_rules() {
        use ActivityKind::{RecoveryRelapsed, Reopened};

        assert_eq!(
            decide(
                RecoveryRelapsed,
                "resolved",
                Some("held"),
                2,
                false,
                None,
                3
            ),
            Some(Action::Reopen { relapse: true })
        );
        assert_eq!(
            decide(RecoveryRelapsed, "active", None, 3, false, None, 3),
            None
        );
        assert_eq!(
            decide(
                RecoveryRelapsed,
                "resolved",
                Some("manual"),
                2,
                false,
                None,
                3
            ),
            None
        );
        assert_eq!(
            decide(
                Reopened,
                "resolved",
                Some("verified_at_resolve"),
                2,
                false,
                None,
                2 + REOPEN_WINDOW_US
            ),
            Some(Action::Reopen { relapse: false })
        );
        assert_eq!(
            decide(
                Reopened,
                "resolved",
                Some("held"),
                2,
                false,
                None,
                3 + REOPEN_WINDOW_US
            ),
            None
        );
    }

    #[test]
    fn detached_posts_never_accept_automated_writes() {
        for kind in [
            ActivityKind::FixApplied,
            ActivityKind::RecoveryHeld,
            ActivityKind::Resolved,
            ActivityKind::RecoveryRelapsed,
            ActivityKind::Reopened,
        ] {
            assert_eq!(
                decide(kind, "detached", Some("held"), 2, false, Some(3), 4),
                None
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn autoresolve_fix_notice_follows_a_completed_change_and_uses_public_text() {
        if !initialize_meta_store().await {
            return;
        }
        core::with_notice_entitlement(with_incidents_v2(true, async {
            incident_activity::install_gate(v2_enabled);
            let org = format!("s67_{}", ider::uuid());
            let incident = alert_incidents::create(
                &org,
                "P2",
                json!({}),
                "Primary",
                now_micros(),
                Some("Checkout outage".into()),
            )
            .await
            .unwrap();
            alert_incidents::acknowledge_with_lead(&org, &incident.id, APPROVER)
                .await
                .unwrap()
                .unwrap();
            let notice_id = publish_fixture(&incident).await;
            let (run_id, step_id) = running_change(&incident).await;
            let db = get_orm_client_rw().await;
            let incident_id = &incident.id;
            let before = incident_activity::after(db, &org, incident_id, 0, 30)
                .await
                .unwrap();
            assert!(
                before
                    .iter()
                    .any(|row| row.kind == ActivityKind::AutoResolveApproved.as_str())
            );
            send(&org, &before).await.unwrap();
            let notice_ids = std::slice::from_ref(&notice_id);
            assert!(
                status_pages::list_notice_updates_for(db, notice_ids)
                    .await
                    .unwrap()
                    .is_empty()
            );

            crate::autoresolve::consume::record_result(
                &org,
                &run_id,
                &step_id,
                StepResultInput {
                    ok: true,
                    unknown: false,
                    result: None,
                    error: None,
                },
                RunTurn {
                    rev: Some(1),
                    tst: None,
                },
            )
            .await
            .unwrap();
            let after =
                incident_activity::after(db, &org, incident_id, before.last().unwrap().n, 30)
                    .await
                    .unwrap();
            assert!(
                after
                    .iter()
                    .any(|row| row.kind == ActivityKind::FixApplied.as_str())
            );
            send(&org, &after).await.unwrap();
            let updates = status_pages::list_notice_updates_for(db, notice_ids)
                .await
                .unwrap();
            let [update] = updates.as_slice() else {
                panic!("expected one public update, found {updates:?}");
            };
            assert_eq!(update.body, "A fix is in place. We are verifying recovery.");
            for private in ["autoresolve", TOOL, CONNECTION, APPROVER] {
                assert!(!update.body.to_ascii_lowercase().contains(private));
            }
        }))
        .await;
    }

    #[cfg(feature = "enterprise")]
    async fn publish_fixture(incident: &Incident) -> String {
        let org = &incident.org_id;
        let page = crate::status_pages::create_page(
            org,
            CreatePageRequest {
                name: "Status".into(),
                description: None,
            },
            APPROVER,
        )
        .await
        .unwrap();
        let component = ider::generate();
        status_page_components::ActiveModel {
            id: Set(component.clone()),
            org_id: Set(org.clone()),
            status_page_id: Set(page.id.clone()),
            name: Set("Checkout".into()),
            sort_order: Set(0),
            created_at: Set(incident.created_at),
            updated_at: Set(incident.created_at),
            ..Default::default()
        }
        .insert(get_orm_client_rw().await)
        .await
        .unwrap();
        core::publish(
            org,
            &incident.id,
            APPROVER,
            core::PublishRequest {
                page_id: Some(page.id),
                component_ids: vec![component],
                impact: Impact::PartialOutage,
                title: "Service disruption".into(),
                body: "Checkout requests are failing.".into(),
            },
            StatusPageMode::Ask,
        )
        .await
        .unwrap()
        .notice
        .id
    }

    #[cfg(feature = "enterprise")]
    async fn running_change(incident: &Incident) -> (String, String) {
        let db = get_orm_client_rw().await;
        let org = &incident.org_id;
        let run_id = ider::uuid();
        let step_id = ider::uuid();
        let now = now_micros();
        let mut new = new_run(&run_id);
        new.org.clone_from(org);
        new.incident_id = Some(incident.id.clone());
        new.connection_ids = json!(["c1"]).to_string();
        new.connection_names = json!({"c1": CONNECTION}).to_string();
        new.now_us = now;
        record_run_with(db, new).await.unwrap().unwrap();
        let mut step = new_step(&run_id, &step_id, "A", 1, "c1", CONNECTION);
        step.org.clone_from(org);
        step.tool = TOOL.into();
        step.state = StepState::Running;
        step.created_at_us = now;
        step.consumed_at_us = Some(now);
        let plan = json!({
            "options": [{
                "title": format!("{TOOL} on {CONNECTION}"), "recommended": true,
                "changes_production_directly": false, "tradeoffs": "", "reason": "", "steps": []
            }],
            "omitted_count": 0
        });
        let history = json!([{
            "revision": 1, "planned_at_us": now, "options": [],
            "attempt": {
                "option_id": "A", "state": "proceeding",
                "incident_binding": {"lifecycle_epoch": incident.lifecycle_epoch, "approved_by": APPROVER}
            }
        }]);
        let txn = db.begin().await.unwrap();
        assert!(
            set_state_with(
                &txn,
                org,
                &run_id,
                &[RunState::Investigating],
                RunState::WaitingApproval,
                RunPatch {
                    updated_at_us: now,
                    ..Default::default()
                }
            )
            .await
            .unwrap()
        );
        assert!(
            transition_with(
                &txn,
                org,
                &run_id,
                &[RunState::WaitingApproval],
                RunState::Proceeding,
                RunPatch {
                    plan: Some(plan.to_string()),
                    plan_history: Some(history.to_string()),
                    chosen_option_id: Some(Some("A".into())),
                    approved_by: Some(Some(APPROVER.into())),
                    approved_at_us: Some(Some(now)),
                    updated_at_us: now,
                    ..Default::default()
                }
            )
            .await
            .unwrap()
        );
        autoresolve_steps::insert_many(&txn, vec![step])
            .await
            .unwrap();
        incident_events::append_in(
            &txn,
            org,
            &incident.id,
            IncidentEvent {
                timestamp: now,
                seq: 0,
                event_type: IncidentEventType::AutoResolveApplying {
                    run_id: run_id.clone(),
                    revision: 1,
                    step_id: step_id.clone(),
                    title: format!("{TOOL} on {CONNECTION}"),
                },
            },
        )
        .await
        .unwrap();
        txn.commit().await.unwrap();
        (run_id, step_id)
    }
}
