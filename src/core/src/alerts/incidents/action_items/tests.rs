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

#[cfg(feature = "enterprise")]
use config::{
    meta::alerts::{incidents::IncidentSeverity, rca_runs::RunTrigger},
    utils::time::now_micros,
};
#[cfg(feature = "enterprise")]
use infra::{
    race::Barriers,
    table::{alert_incidents, oncall_teams, rca_runs::RunUpdate},
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::with_incidents_v2;
#[cfg(feature = "enterprise")]
use serde_json::json;

#[cfg(not(feature = "enterprise"))]
use super::recurrences_after;
#[cfg(feature = "enterprise")]
use super::*;
#[cfg(feature = "enterprise")]
use crate::alerts::{
    incidents::{
        declare::tests::{declare_with_context_for_test, initialize_meta_store},
        reviews,
    },
    rca_runs::{complete_run, tests::start},
};

#[cfg(feature = "enterprise")]
const ACTOR: &str = "responder@example.test";

#[cfg(feature = "enterprise")]
pub(super) async fn postgres() -> bool {
    if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
        eprintln!("skipped: set ZO_META_STORE=postgres for s37 database tests");
        return false;
    }
    initialize_meta_store().await
}

#[cfg(feature = "enterprise")]
pub(super) async fn incident(org: &str) -> String {
    alert_incidents::create(
        org,
        "P2",
        json!({"service": "checkout"}),
        "Primary",
        now_micros(),
        Some("Checkout errors".into()),
    )
    .await
    .unwrap()
    .id
}

#[test]
fn s37_recurrences_after() {
    let occurrences = [
        ("checkout", 1),
        ("checkout", 5),
        ("other", 11),
        ("checkout", 20),
    ];
    assert_eq!(recurrences_after(occurrences, "checkout", 5), (1, 1));
    assert_eq!(recurrences_after(occurrences, "checkout", 0), (0, 3));
    assert_eq!(recurrences_after(occurrences, "other", 12), (1, 0));
    assert_eq!(recurrences_after(occurrences, "missing", 5), (0, 0));
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_accept_matrix_uses_get_prefill() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = incident(&org).await;
        let team = oncall_teams::create(&org, "Checkout", "UTC", None)
            .await
            .unwrap();
        oncall_teams::add_member(&team.id, ACTOR).await.unwrap();
        alert_incidents::set_owner_team_if_unset(&org, &id, &team.id)
            .await
            .unwrap();
        alert_incidents::update_assigned_to(&org, &id, Some(ACTOR))
            .await
            .unwrap();

        let mut request = item_request(ActionItemKind::Repair);
        request.owner_email = None;
        request.due_at = None;
        let proposed = create(&org, &id, ACTOR, false, request).await.unwrap();
        assert_eq!(proposed.state, ActionItemState::Proposed);
        assert!(
            review_projection(get_orm_client_rw().await, &org, &id)
                .await
                .unwrap()
                .0
                .is_empty()
        );

        let items = list_for_incident(&org, &id).await.unwrap();
        let prefill = &items[0];
        assert_eq!(prefill.suggested_owner_email.as_deref(), Some(ACTOR));
        assert!(prefill.suggested_due_at.is_some());
        for (email, team, due) in [
            (None, None, None),
            (Some(" ".to_owned()), None, prefill.suggested_due_at),
            (Some(ACTOR.to_owned()), None, None),
        ] {
            let request = AcceptRequest {
                owner_email: email,
                owner_team_id: team,
                due_at: due,
            };
            assert!(matches!(
                accept(&org, &proposed.id, ACTOR, false, request).await,
                Err(Error::Invalid(_))
            ));
        }
        let accepted = accept(
            &org,
            &proposed.id,
            ACTOR,
            false,
            AcceptRequest {
                owner_email: prefill.suggested_owner_email.clone(),
                owner_team_id: None,
                due_at: prefill.suggested_due_at,
            },
        )
        .await
        .unwrap();
        assert_eq!(accepted.state, ActionItemState::Open);
        assert_eq!(accepted.owner_email.as_deref(), Some(ACTOR));
        let mut request = item_request(ActionItemKind::Repair);
        request.owner_email = None;
        request.due_at = None;
        let proposed = create(&org, &id, ACTOR, false, request).await.unwrap();
        let team_only = accept(
            &org,
            &proposed.id,
            ACTOR,
            false,
            AcceptRequest {
                owner_email: None,
                owner_team_id: Some(team.id.clone()),
                due_at: prefill.suggested_due_at,
            },
        )
        .await
        .unwrap();
        assert_eq!(team_only.owner_team_id.as_deref(), Some(team.id.as_str()));
        assert_eq!(
            review_projection(get_orm_client_rw().await, &org, &id)
                .await
                .unwrap()
                .0
                .len(),
            2
        );
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_done_without_proof_is_refused() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = incident(&org).await;
        for kind in [ActionItemKind::Detect, ActionItemKind::Prevent] {
            let open = create(&org, &id, ACTOR, false, item_request(kind))
                .await
                .unwrap();
            let working = patch(
                &org,
                &open.id,
                ACTOR,
                false,
                state_patch(&open, "in_progress", None),
            )
            .await
            .unwrap();
            let refused = patch(
                &org,
                &open.id,
                ACTOR,
                false,
                state_patch(&working, "done", Some(" ")),
            )
            .await;
            assert!(matches!(refused, Err(Error::Invalid(_))));
            assert_eq!(get(&org, &open.id).await.unwrap(), working);
            let closed = patch(
                &org,
                &open.id,
                ACTOR,
                false,
                state_patch(&working, "done", Some("Verified in production")),
            )
            .await
            .unwrap();
            assert_eq!(closed.state, ActionItemState::Done);
            assert_eq!(closed.done_by.as_deref(), Some(ACTOR));
            assert!(closed.done_at.is_some());
            assert!(matches!(
                patch(
                    &org,
                    &open.id,
                    ACTOR,
                    false,
                    state_patch(&working, "done", Some("Stale"))
                )
                .await,
                Err(Error::Stale),
            ));
            delete(&org, &open.id, ACTOR, false, None).await.unwrap();
            assert!(matches!(
                patch(
                    &org,
                    &open.id,
                    ACTOR,
                    false,
                    state_patch(&closed, "done", Some("proof"))
                )
                .await,
                Err(Error::NotFound)
            ));
        }
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_detect_item_once() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, id, _) = declare_with_context_for_test().await;
        resolve(&org, &id).await;
        let race = Barriers::new();
        race.arm("incident_review.before_draft_lock", 2);
        let draft = || race.run(reviews::request_draft(&org, &id, Some(ACTOR), None));
        let (first, second) = tokio::join!(draft(), draft());
        assert_eq!(first.unwrap().id, second.unwrap().id);
        race.assert_all_met();

        let items = list_for_incident(&org, &id).await.unwrap();
        assert_eq!(items.len(), 1);
        let detect = &items[0];
        assert_eq!(detect.kind, ActionItemKind::Detect);
        assert_eq!(detect.origin, ActionOrigin::System);
        assert_eq!(
            detect.origin_ref.as_deref(),
            Some(format!("detect:{id}").as_str())
        );
        assert_eq!(detect.title, "Add an alert for Checkout errors");
        assert!(
            detect
                .detail
                .as_deref()
                .unwrap()
                .starts_with("declared 5m after impact start")
        );
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_detect_item_none_when_an_alert_preceded_declare() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, id, impact_start) = declare_with_context_for_test().await;
        alert_incidents::add_alert_to_incident(
            &id,
            "first-alert",
            "Checkout errors",
            "internal",
            impact_start,
            "alert_id",
        )
        .await
        .unwrap();
        resolve(&org, &id).await;
        reviews::request_draft(&org, &id, Some(ACTOR), None)
            .await
            .unwrap();
        assert!(list_for_incident(&org, &id).await.unwrap().is_empty());
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_run_proposals_are_idempotent_by_origin_ref() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = incident(&org).await;
        let run = start(&org, &id, RunTrigger::Manual).await;
        let output = run_result();
        assert!(
            complete_run(&org, &run, "Report", output.clone())
                .await
                .unwrap()
        );
        assert!(!complete_run(&org, &run, "Report", output).await.unwrap());
        let items = list_for_incident(&org, &id).await.unwrap();
        assert_eq!(items.len(), 1);
        propose_run(&org, &run).await.unwrap();
        assert_eq!(list_for_incident(&org, &id).await.unwrap().len(), 1);
        let proposed = &items[0];
        assert_eq!(
            proposed.origin_ref.as_deref(),
            Some(format!("{run}:0").as_str())
        );
        assert_eq!(proposed.state, ActionItemState::Proposed);
        assert_eq!(proposed.origin, ActionOrigin::Ai);

        delete(&org, &proposed.id, ACTOR, false, None)
            .await
            .unwrap();
        propose_run(&org, &run).await.unwrap();
        assert!(list_for_incident(&org, &id).await.unwrap().is_empty());
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_run_proposals_truncate_title_and_service_at_character_limits() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = alert_incidents::create(
            &org,
            "P2",
            json!({"service": "é".repeat(257)}),
            "Primary",
            now_micros(),
            Some("Checkout errors".into()),
        )
        .await
        .unwrap()
        .id;
        let run = start(&org, &id, RunTrigger::Manual).await;
        let mut output = run_result();
        output.result.as_mut().unwrap()["verdict"]["proposed_actions"][0]["title"] =
            json!("界".repeat(257));
        assert!(complete_run(&org, &run, "Report", output).await.unwrap());
        let items = list_for_incident(&org, &id).await.unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "界".repeat(256));
        assert_eq!(items[0].service_name, Some("é".repeat(256)));
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_review_projection_caps_accepted_items_in_priority_and_due_order() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = incident(&org).await;
        let mut request = item_request(ActionItemKind::Investigate);
        request.priority = IncidentSeverity::P1;
        request.owner_email = None;
        request.due_at = None;
        create(&org, &id, ACTOR, false, request).await.unwrap();
        for (priority, due) in std::iter::once((IncidentSeverity::P1, 2000))
            .chain((1000..1052).rev().map(|due| (IncidentSeverity::P2, due)))
        {
            let mut request = item_request(ActionItemKind::Investigate);
            request.priority = priority;
            request.owner_email = Some(ACTOR.into());
            request.due_at = Some(due);
            create(&org, &id, ACTOR, false, request).await.unwrap();
        }

        let (items, omitted) = review_projection(get_orm_client_rw().await, &org, &id)
            .await
            .unwrap();
        assert_eq!(omitted, 3);
        assert!(items.iter().all(|item| item.state == "open"));
        let due_dates: Vec<_> = items.iter().filter_map(|item| item.due_at).collect();
        assert_eq!(
            due_dates,
            std::iter::once(2000).chain(1000..1049).collect::<Vec<_>>()
        );
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_system_proposals_skip_archived_incidents() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let (org, id, _) = declare_with_context_for_test().await;
        let run = start(&org, &id, RunTrigger::Manual).await;
        resolve(&org, &id).await;
        alert_incidents::archive(&org, &id, ACTOR).await.unwrap();
        assert!(
            complete_run(&org, &run, "Report", run_result())
                .await
                .unwrap()
        );
        reviews::request_draft(&org, &id, Some(ACTOR), None)
            .await
            .unwrap();
        assert!(list_for_incident(&org, &id).await.unwrap().is_empty());
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_fenced_completion_has_no_proposals() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let id = incident(&org).await;
        let run = start(&org, &id, RunTrigger::Manual).await;
        alert_incidents::mark_security_case(&org, &id)
            .await
            .unwrap();
        let output = RunUpdate {
            withhold_if_case: true,
            ..run_result()
        };
        assert!(complete_run(&org, &run, "Report", output).await.unwrap());
        assert!(list_for_incident(&org, &id).await.unwrap().is_empty());
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s37_v2_off_skips_proposal_hooks() {
    if !postgres().await {
        return;
    }
    let (org, id, _) = with_incidents_v2(true, declare_with_context_for_test()).await;
    let run = with_incidents_v2(false, async {
        let run = start(&org, &id, RunTrigger::Manual).await;
        assert!(
            complete_run(&org, &run, "Report", run_result())
                .await
                .unwrap()
        );
        resolve(&org, &id).await;
        reviews::request_draft(&org, &id, Some(ACTOR), None)
            .await
            .unwrap();
        run
    })
    .await;
    assert!(list_for_incident(&org, &id).await.unwrap().is_empty());
    with_incidents_v2(true, async {
        propose_run(&org, &run).await.unwrap();
        assert_eq!(list_for_incident(&org, &id).await.unwrap().len(), 1);
    })
    .await;
}

#[cfg(feature = "enterprise")]
fn item_request(kind: ActionItemKind) -> CreateRequest {
    CreateRequest {
        title: "Review the checkout autoscaling settings".into(),
        detail: None,
        kind,
        priority: IncidentSeverity::P2,
        owner_email: Some(ACTOR.into()),
        owner_team_id: None,
        due_at: Some(now_micros() + 60_000_000),
        service_name: None,
    }
}

#[cfg(feature = "enterprise")]
fn state_patch(item: &ActionItem, state: &str, proof: Option<&str>) -> PatchRequest {
    serde_json::from_value(json!({
        "expected_updated_at": item.updated_at,
        "state": state,
        "done_proof": proof,
    }))
    .unwrap()
}

#[cfg(feature = "enterprise")]
async fn resolve(org: &str, id: &str) {
    alert_incidents::update_status_by(org, id, "resolved", ACTOR)
        .await
        .unwrap();
}

#[cfg(feature = "enterprise")]
fn run_result() -> RunUpdate {
    RunUpdate {
        result: Some(json!({
            "schema_version": 1,
            "verdict": {
                "probable_cause": "Queue depth exceeded worker capacity",
                "confidence": "high",
                "page_recommendation": {"action": "page", "reason": "Requests are failing"},
                "report_ref": "report",
                "proposed_actions": [{
                    "title": "Scale the checkout worker pool",
                    "kind": "scale",
                    "detail": "Raise the minimum number of workers",
                }],
            }
        })),
        ..RunUpdate::default()
    }
}
