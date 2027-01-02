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

//! Super-cluster queue processor for incident synchronization.
//!
//! Synchronizes alert correlation incidents across regions including:
//! - Incident creation with correlation keys
//! - Status updates (open/acknowledged/resolved)
//! - Alert additions to existing incidents
//!
//! Idempotency: Checks for existing incidents before creation to prevent duplicates.

use config::meta::alerts::incidents::Resolution;
use infra::{
    errors::Result,
    table::{alert_incident_links, alert_incidents},
};
use o2_enterprise::enterprise::super_cluster::queue::{
    IncidentLinkMessage, IncidentMessage, IncidentUnmuteMessage, Message,
};

pub(crate) async fn process(msg: Message) -> Result<()> {
    let msg = msg.try_into().map_err(|e| {
        infra::errors::Error::Message(format!("[INCIDENTS] Failed to deserialize: {e}"))
    })?;
    process_msg(msg).await
}

/// A move out or a remembered pair verdict another region wrote.
pub(crate) async fn process_membership(msg: Message) -> Result<()> {
    let msg = msg.try_into().map_err(|e| {
        infra::errors::Error::Message(format!("[INCIDENTS] Failed to deserialize membership: {e}"))
    })?;
    o2_enterprise::enterprise::alerts::incident_membership::apply_replicated(msg).await
}

/// Applies the link only when newer than the stored row, so a redelivered or late message
/// changes nothing; neither incident need exist yet.
pub(crate) async fn process_link(msg: Message) -> Result<()> {
    let IncidentLinkMessage { link } = msg.try_into().map_err(|e| {
        infra::errors::Error::Message(format!("[INCIDENTS] Failed to deserialize link: {e}"))
    })?;
    alert_incident_links::apply_newer(link).await?;
    Ok(())
}

pub(crate) async fn process_unmute(msg: Message) -> Result<()> {
    let IncidentUnmuteMessage {
        org_id,
        incident_id,
    } = msg.try_into().map_err(|e| {
        infra::errors::Error::Message(format!("[INCIDENTS] Failed to deserialize unmute: {e}"))
    })?;
    log::debug!("[SUPER_CLUSTER:incidents] Unmute org={org_id} id={incident_id}");
    // The primary, not a lagging replica: a missing incident redelivers until its Create lands.
    let Some(incident) = alert_incidents::get_rw(&org_id, &incident_id).await? else {
        return Err(infra::errors::Error::Message(format!(
            "[INCIDENTS] unmute for {org_id}/{incident_id} arrived before the incident; retrying"
        )));
    };
    if let Some(downtime_id) = incident.muted_by_downtime_id {
        alert_incidents::clear_muted_by_downtime_id(&org_id, &incident_id, &downtime_id).await?;
    }
    Ok(())
}

pub(crate) async fn process_msg(msg: IncidentMessage) -> Result<()> {
    match msg {
        IncidentMessage::Create {
            org_id,
            correlation_key: key_type,
            severity,
            stable_dimensions: group_values,
            first_alert_at,
            title,
            muted_by_downtime_id,
            incident_id,
        } => {
            log::debug!(
                "[SUPER_CLUSTER:incidents] Create incident org={org_id} key_type={key_type}"
            );
            let create = alert_incidents::IncidentCreate {
                severity: &severity,
                group_values,
                key_type: &key_type,
                first_alert_at,
                title,
                muted_by_downtime_id,
            };
            match incident_id {
                Some(id) => {
                    alert_incidents::create_as(&org_id, &id, create).await?;
                }
                None => {
                    alert_incidents::create_with_mute(
                        &org_id,
                        create.severity,
                        create.group_values,
                        create.key_type,
                        create.first_alert_at,
                        create.title,
                        create.muted_by_downtime_id,
                    )
                    .await?;
                }
            }
        }
        IncidentMessage::UpdateStatus {
            org_id,
            incident_id,
            status,
            close,
        } => {
            log::debug!(
                "[SUPER_CLUSTER:incidents] Update status org={org_id} id={incident_id} status={status}"
            );
            match close {
                Some(close) => {
                    apply_close(&org_id, &incident_id, &status, &close).await?;
                }
                None => {
                    alert_incidents::update_status(&org_id, &incident_id, &status).await?;
                }
            }
        }
        IncidentMessage::AddAlert {
            org_id,
            incident_id,
            alert_id,
            alert_name,
            alert_fired_at,
            correlation_reason,
            labels,
            severity,
            row_labels,
        } => {
            log::debug!(
                "[SUPER_CLUSTER:incidents] Add alert to org_id={org_id} incident id={incident_id} alert={alert_id}",
            );
            let alert = alert_incidents::FirstAlert {
                alert_id: &alert_id,
                alert_name: &alert_name,
                alert_kind: "internal",
                correlation_reason: &correlation_reason,
                labels: labels.as_deref(),
                severity: severity.as_deref(),
                row_labels: row_labels.as_deref(),
            };
            let at = alert_fired_at;
            let linked =
                alert_incidents::add_labelled_alert_to_incident(&incident_id, &alert, at).await?;
            if linked == alert_incidents::Linked::Separated {
                // The origin placed it before it saw the separation: it goes where the origin's
                // copy of the move takes it, or stays where the origin put it.
                let moved = alert_incidents::moved_out_to(&org_id, &incident_id, &alert_id).await?;
                let target = moved.as_deref().unwrap_or(&incident_id);
                alert_incidents::add_placed_alert_to_incident(&org_id, target, &alert, at).await?;
            }
        }
        IncidentMessage::ResolveAlert {
            org_id,
            incident_id,
            alert_id,
            resolved_at,
            onset,
        } => {
            log::debug!(
                "[SUPER_CLUSTER:incidents] Resolve alert org={org_id} incident={incident_id} alert={alert_id}"
            );
            // An older node sends no onset, and then every open firing of the alert resolves.
            let (id, alert) = (&incident_id, &alert_id);
            alert_incidents::resolve_firings_fired_by(id, alert, onset, resolved_at).await?;
            // Named before the origin saw the move: the firings recover where the move took them,
            // which resolves as the origin's copy of the move leaves it.
            if !alert_incidents::has_member(id, alert).await?
                && let Some(moved) = alert_incidents::moved_out_to(&org_id, id, alert).await?
            {
                alert_incidents::resolve_firings_fired_by(&moved, alert, onset, resolved_at)
                    .await?;
                alert_incidents::resolve_if_recovered(&org_id, &moved, false).await?;
            }
        }
    }
    Ok(())
}

/// Applies a close with who made it and why; a cause sent later joins the close already here.
async fn apply_close(
    org_id: &str,
    incident_id: &str,
    status: &str,
    close: &Resolution,
) -> Result<()> {
    let held = alert_incidents::get(org_id, incident_id).await?;
    let resolved_at = held
        .filter(|incident| incident.status == "resolved")
        .and_then(|incident| incident.resolved_at);
    match resolved_at {
        Some(at) => {
            alert_incidents::resolution::record_resolution(org_id, incident_id, at, close).await?;
        }
        None => {
            alert_incidents::update_status_by(org_id, incident_id, status, close).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use infra::table::entity::{
        alert_incident_alerts, alert_incident_links as link_rows, alert_incidents as incident_rows,
        alert_pair_verdicts, alert_states, incident_events,
    };
    use o2_enterprise::enterprise::super_cluster::queue::MessageType;
    use sea_orm::{ConnectionTrait, Schema};

    use super::*;

    const ONSET: i64 = 1_793_784_600_000_000;
    const LATER: i64 = ONSET + 3_600_000_000;
    const RECOVERED: i64 = ONSET + 1_800_000_000;

    /// The meta store the consumer writes through: SQLite, or Postgres when `ZO_META_STORE` says.
    async fn meta_store() {
        static TABLES: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        TABLES
            .get_or_init(|| async {
                std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
                let conn = infra::db::get_orm_client_rw().await;
                let backend = conn.get_database_backend();
                let schema = Schema::new(backend);
                for mut table in [
                    schema.create_table_from_entity(incident_rows::Entity),
                    schema.create_table_from_entity(alert_incident_alerts::Entity),
                    schema.create_table_from_entity(incident_events::Entity),
                    schema.create_table_from_entity(alert_pair_verdicts::Entity),
                    schema.create_table_from_entity(link_rows::Entity),
                    schema.create_table_from_entity(alert_states::Entity),
                ] {
                    conn.execute(backend.build(table.if_not_exists()))
                        .await
                        .unwrap();
                }
            })
            .await;
        let store = std::env::var("ZO_META_STORE").unwrap_or_default();
        eprintln!(
            "meta store: {}",
            if store.is_empty() { "sqlite" } else { &store }
        );
    }

    /// An incident holding two firings of one finding: at its onset, and one an hour later.
    async fn incident_with_a_later_firing(org: &str) -> String {
        let incident =
            alert_incidents::create(org, "P2", serde_json::json!({}), "AlertId", ONSET, None)
                .await
                .unwrap();
        for fired_at in [ONSET, LATER] {
            alert_incidents::add_alert_to_incident(
                &incident.id,
                "stream-silence-checkout",
                "checkout (logs) stopped sending data",
                "internal",
                fired_at,
                "same alert",
            )
            .await
            .unwrap();
        }
        incident.id
    }

    async fn resolved_by_firing(incident_id: &str) -> Vec<(i64, Option<i64>)> {
        let mut links: Vec<_> = alert_incidents::get_incident_alerts_rw(incident_id)
            .await
            .unwrap()
            .into_iter()
            .map(|link| (link.alert_fired_at, link.resolved_at))
            .collect();
        links.sort();
        links
    }

    fn resolve(incident_id: &str, onset: Option<i64>) -> IncidentMessage {
        IncidentMessage::ResolveAlert {
            org_id: "demo-org".to_string(),
            incident_id: incident_id.to_string(),
            alert_id: "stream-silence-checkout".to_string(),
            resolved_at: RECOVERED,
            onset,
        }
    }

    #[tokio::test]
    async fn a_remote_create_keeps_an_escalated_incidents_id_and_picks_one_otherwise() {
        meta_store().await;
        let org = format!("create_{}", config::ider::ksuid());
        let create = |incident_id: Option<&str>| IncidentMessage::Create {
            org_id: org.clone(),
            correlation_key: "AlertId".to_string(),
            severity: "P1".to_string(),
            stable_dimensions: serde_json::json!({}),
            first_alert_at: ONSET,
            title: Some("Brute force".to_string()),
            muted_by_downtime_id: None,
            incident_id: incident_id.map(str::to_string),
        };
        let escalated = config::ider::ksuid();
        // (message id, rows the org holds after it): a repeat of the escalated create adds none.
        for (incident_id, rows) in [
            (None, 1),
            (Some(escalated.as_str()), 2),
            (Some(escalated.as_str()), 2),
        ] {
            process_msg(create(incident_id)).await.unwrap();
            let held = alert_incidents::count(&org, None).await.unwrap();
            assert_eq!(held, rows, "{incident_id:?}");
        }
        let held = alert_incidents::get(&org, &escalated)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (held.severity.as_str(), held.title.as_deref()),
            ("P1", Some("Brute force"))
        );
    }

    #[tokio::test]
    async fn a_remote_close_keeps_who_closed_it_and_a_cause_given_later() {
        use config::meta::{alerts::incidents::SYSTEM_USER_EMAIL, oncall::ResolutionCause};

        meta_store().await;
        let org = format!("close_{}", config::ider::ksuid());
        let id = incident_with_a_later_firing(&org).await;
        let send = |close: Option<Resolution>| {
            process_msg(IncidentMessage::UpdateStatus {
                org_id: org.clone(),
                incident_id: id.clone(),
                status: "resolved".to_string(),
                close,
            })
        };
        let by = |by: &str, cause| Resolution {
            by: by.to_string(),
            cause,
            note: None,
        };
        let held = || async { alert_incidents::get(&org, &id).await.unwrap().unwrap() };

        send(Some(by(SYSTEM_USER_EMAIL, None))).await.unwrap();
        let closed = held().await;
        assert_eq!(closed.resolved_by.as_deref(), Some(SYSTEM_USER_EMAIL));

        let cause = Some(ResolutionCause::NoisyThreshold);
        send(Some(by("ana@example.com", cause))).await.unwrap();
        let explained = held().await;
        assert_eq!(explained.resolved_by.as_deref(), Some("ana@example.com"));
        assert_eq!(explained.resolve_cause.as_deref(), Some("noisy_threshold"));
        assert_eq!(explained.resolved_at, closed.resolved_at);

        // An older node sends no closer.
        send(None).await.unwrap();
        assert_eq!(held().await.status, "resolved");
    }

    #[tokio::test]
    async fn a_remote_firing_and_recovery_of_a_separated_alert_land_where_its_origin_holds_it() {
        use config::meta::alerts::incidents::{InferredBy, SplitNote};

        meta_store().await;
        let split = SplitNote {
            alert_id: "moved".to_string(),
            alert_name: "moved".to_string(),
            inferred_by: InferredBy::Ai,
            reason: "Different service.".to_string(),
        };
        let settled = LATER + 1;
        // (moved out here, recovered before the move, its incident re-keyed by a later firing).
        // Only remembered: nothing moves it out of the incident its origin put it in.
        let cases = [
            (true, false, false),
            (true, true, false),
            (true, false, true),
            (false, false, false),
        ];
        let mut landed = Vec::new();
        for (moved_here, recovered, rekeyed) in cases {
            let org = format!("separated_{}", config::ider::ksuid());
            let pair = |opener: &str| alert_pair_verdicts::Model {
                org_id: org.clone(),
                alert_a: "moved".to_string(),
                alert_b: opener.to_string(),
                verdict: infra::table::incident_membership::SEPARATE.to_string(),
                reason: "Different service.".to_string(),
                decided_by: "ai".to_string(),
                signal: None,
                expires_at: i64::MAX,
            };
            let incident =
                alert_incidents::create(&org, "P2", serde_json::json!({}), "Primary", ONSET, None);
            let incident = incident.await.unwrap();
            for (alert, at) in [("opener", ONSET), ("moved", ONSET + 1)] {
                alert_incidents::add_alert_to_incident(
                    &incident.id,
                    alert,
                    alert,
                    "internal",
                    at,
                    "t",
                )
                .await
                .unwrap();
            }
            if recovered {
                let resolved =
                    alert_incidents::resolve_alert_firings(&incident.id, "moved", RECOVERED);
                resolved.await.unwrap();
            }
            let held_in = if moved_here {
                let removal = alert_incidents::remove_member(
                    &org,
                    &incident.id,
                    &split,
                    Some(&pair),
                    None,
                    None,
                );
                removal.await.unwrap().unwrap().moved_to
            } else {
                let remembered = infra::table::incident_membership::put_pair(pair("opener"));
                remembered.await.unwrap();
                incident.id.clone()
            };
            if rekeyed {
                let dims = serde_json::json!({"service": "other"});
                let upgrade = alert_incidents::upgrade_incident_group_values(
                    &org,
                    &held_in,
                    dims,
                    "Primary",
                    1,
                    ONSET + 1,
                );
                upgrade.await.unwrap();
            }
            let placed = process_msg(IncidentMessage::AddAlert {
                org_id: org.clone(),
                incident_id: incident.id.clone(),
                alert_id: "moved".to_string(),
                alert_name: "moved".to_string(),
                alert_fired_at: LATER,
                correlation_reason: "t".to_string(),
                labels: None,
                severity: Some("P3".to_string()),
                row_labels: None,
            })
            .await;
            let recovery = process_msg(IncidentMessage::ResolveAlert {
                org_id: org.clone(),
                incident_id: incident.id.clone(),
                alert_id: "moved".to_string(),
                resolved_at: settled,
                onset: Some(LATER),
            })
            .await;
            let held = alert_incidents::find_incident_with_firing(&org, "moved", LATER);
            let held = held.await.unwrap().map(|incident| incident.id);
            let status = alert_incidents::get_rw(&org, &held_in).await.unwrap();
            landed.push((
                placed.is_ok() && recovery.is_ok(),
                held.as_deref() == Some(held_in.as_str()),
                resolved_by_firing(&held_in).await,
                status.map(|incident| incident.status),
            ));
        }
        let resolved = Some("resolved".to_string());
        let moved = |first: i64| {
            let firings = vec![(ONSET + 1, Some(first)), (LATER, Some(settled))];
            (true, true, firings, resolved.clone())
        };
        let remembered = vec![
            (ONSET, None),
            (ONSET + 1, Some(settled)),
            (LATER, Some(settled)),
        ];
        let want = vec![
            moved(settled),
            moved(RECOVERED),
            moved(settled),
            (true, true, remembered, Some("open".to_string())),
        ];
        assert_eq!(landed, want);
    }

    #[tokio::test]
    async fn a_remote_resolve_with_an_onset_keeps_a_later_firing_open_and_one_without_resolves_all()
    {
        meta_store().await;
        let with_onset = incident_with_a_later_firing("demo-org").await;
        process_msg(resolve(&with_onset, Some(ONSET)))
            .await
            .unwrap();
        assert_eq!(
            resolved_by_firing(&with_onset).await,
            vec![(ONSET, Some(RECOVERED)), (LATER, None)],
            "a firing that joined after the onset is another episode and stays open"
        );

        let from_an_older_node = incident_with_a_later_firing("demo-org").await;
        process_msg(resolve(&from_an_older_node, None))
            .await
            .unwrap();
        assert_eq!(
            resolved_by_firing(&from_an_older_node).await,
            vec![(ONSET, Some(RECOVERED)), (LATER, Some(RECOVERED))],
            "without an onset every open firing of the alert resolves, as before"
        );
    }

    fn link_message(org: &str, direction: &str, updated_at: i64) -> Message {
        let link = link_rows::Model {
            org_id: org.to_string(),
            incident_a: "inc-a".to_string(),
            incident_b: "inc-b".to_string(),
            direction: direction.to_string(),
            path: "[]".to_string(),
            created_at: 1,
            updated_at,
        };
        let payload = config::utils::json::to_vec(&IncidentLinkMessage { link }).unwrap();
        Message::new(
            format!("/incidents/{org}/inc-a"),
            Some(payload.into()),
            None,
            true,
            MessageType::IncidentLink,
        )
    }

    #[tokio::test]
    async fn resolving_an_incident_keeps_its_links_and_deleting_it_removes_them() {
        meta_store().await;
        let org = format!("lifecycle_{}", config::ider::ksuid());
        let mut ids = Vec::new();
        for _ in 0..2 {
            let made =
                alert_incidents::create(&org, "P2", serde_json::json!({}), "Primary", ONSET, None);
            ids.push(made.await.unwrap().id);
        }
        let (kept, doomed) = (&ids[0], &ids[1]);
        let (a, b) = alert_incident_links::pair_key(kept, doomed);
        let held = |direction: &str| link_rows::Model {
            org_id: org.clone(),
            incident_a: a.clone(),
            incident_b: b.clone(),
            direction: direction.to_string(),
            path: "[]".to_string(),
            created_at: 1,
            updated_at: 2,
        };
        alert_incident_links::apply_newer(held("none"))
            .await
            .unwrap();

        alert_incidents::update_status(&org, doomed, "resolved")
            .await
            .unwrap();
        let after_resolve = alert_incident_links::of_incident(&org, kept).await.unwrap();
        assert_eq!(
            after_resolve.len(),
            1,
            "a resolved incident keeps its links"
        );

        assert!(
            alert_incidents::discard_unlinked(&org, doomed)
                .await
                .unwrap()
        );
        assert!(
            alert_incident_links::of_incident(&org, kept)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_redelivered_or_out_of_order_link_changes_nothing_and_needs_no_incident() {
        meta_store().await;
        let org = format!("links_{}", config::ider::ksuid());
        // delivered newest first, then the older one and a redelivery of the newest
        for (direction, at) in [("a_to_b", 30), ("none", 10), ("a_to_b", 30)] {
            process_link(link_message(&org, direction, at))
                .await
                .unwrap();
        }
        let held = held_link(&org, "inc-b", "inc-a").await;
        let held = held.expect("the link landed without either incident");
        assert_eq!((held.direction.as_str(), held.updated_at), ("a_to_b", 30));

        process_link(link_message(&org, "withdrawn", 40))
            .await
            .unwrap();
        let held = held_link(&org, "inc-a", "inc-b").await;
        assert_eq!(held.unwrap().direction, "withdrawn");
    }

    async fn held_link(org: &str, x: &str, y: &str) -> Option<link_rows::Model> {
        let (a, b) = alert_incident_links::pair_key(x, y);
        alert_incident_links::of_incident(org, &a)
            .await
            .unwrap()
            .into_iter()
            .find(|row| row.incident_b == b)
    }

    #[tokio::test]
    async fn a_replicated_firing_keeps_its_row_labels_and_one_without_them_stores_none() {
        meta_store().await;
        let incident = alert_incidents::create(
            "demo-org",
            "P2",
            serde_json::json!({}),
            "AlertId",
            ONSET,
            None,
        )
        .await
        .unwrap();
        let rows = r#"{"sets":[{"chassis_id":"c2"}],"cut":true}"#;
        let add = |alert_fired_at: i64, row_labels: Option<&str>| IncidentMessage::AddAlert {
            org_id: "demo-org".to_string(),
            incident_id: incident.id.clone(),
            alert_id: "switch-down".to_string(),
            alert_name: "switch down".to_string(),
            alert_fired_at,
            correlation_reason: "alert_id".to_string(),
            labels: Some(r#"{"chassis_id":"c1"}"#.to_string()),
            severity: None,
            row_labels: row_labels.map(str::to_string),
        };
        process_msg(add(ONSET, Some(rows))).await.unwrap();
        process_msg(add(LATER, None)).await.unwrap();
        let mut stored: Vec<_> = alert_incidents::get_incident_alerts_rw(&incident.id)
            .await
            .unwrap()
            .into_iter()
            .map(|link| (link.alert_fired_at, link.row_labels))
            .collect();
        stored.sort();
        assert_eq!(stored, [(ONSET, Some(rows.to_string())), (LATER, None)]);
    }
}
