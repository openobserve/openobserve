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

use config::meta::destinations::{Destination, Endpoint, Module};
use infra::table::destinations;
use o2_enterprise::enterprise::common::config::with_incidents_v2;

use super::*;
use crate::alerts::incidents::declare::tests::initialize_meta_store;

#[tokio::test]
async fn s38_only_confirmed_stakeholder_updates_move_the_reminder() {
    if config::get_config().common.meta_store != "postgres" || !initialize_meta_store().await {
        return;
    }
    with_incidents_v2(true, async {
        let incident = incident_with_channel().await;
        let org = &incident.org_id;
        let id = &incident.id;
        let db = get_orm_client_rw().await;
        let timing = || timing_with_interval(db, org, id, incident.created_at, 30);
        let actor = "incident-lead@example.test";
        let team = update(StakeholderAudience::Team);
        let leadership = update(StakeholderAudience::Leadership);

        let missing = send_with(org, id, actor, &team, false, async |intent, _| {
            assert_intent_is_committed(intent).await;
            assert_eq!(timing().await.unwrap().last_sent_at, None);
            Err(NotifyError::Transport(
                "Test destination failure".to_owned(),
            ))
        })
        .await;
        assert!(matches!(missing, Err(Error::Delivery(_))));
        let unsent = timing().await.unwrap();
        assert_eq!(unsent.last_sent_at, None);
        assert_eq!(unsent.next_due_at, Some(deadline(incident.created_at, 30)));

        let sent = send_with(org, id, actor, &leadership, false, async |intent, _| {
            assert_intent_is_committed(intent).await;
            Ok(())
        })
        .await
        .unwrap();
        let failed = send_with(org, id, actor, &team, false, async |_, _| {
            Err(NotifyError::Transport(
                "Test destination failure".to_owned(),
            ))
        })
        .await;
        assert!(matches!(failed, Err(Error::Delivery(_))));
        let confirmed = timing().await.unwrap();
        assert_eq!(confirmed.last_sent_at, Some(sent.sent_at));
        assert_eq!(
            confirmed.last_audience,
            Some(StakeholderAudience::Leadership)
        );
        assert_eq!(confirmed.next_due_at, Some(deadline(sent.sent_at, 30)));
    })
    .await;
}

async fn incident_with_channel() -> Model {
    let org = format!("s38_{}", config::ider::uuid());
    let incident = alert_incidents::create(
        &org,
        "P2",
        serde_json::json!({}),
        "Primary",
        now_micros(),
        Some("Checkout outage".to_owned()),
    )
    .await
    .unwrap();
    let target = destinations::put(Destination {
        name: "updates".to_owned(),
        org_id: org.clone(),
        module: Module::Alert {
            template: None,
            destination_type: DestinationType::Http(Endpoint {
                url: "https://example.test/updates".to_owned(),
                ..Default::default()
            }),
        },
        ..Default::default()
    })
    .await
    .unwrap();
    let team = oncall_teams::create(&org, "Owners", "UTC", None)
        .await
        .unwrap();
    oncall_teams::set_channel(&org, &team.id, Some(vec![target.name]))
        .await
        .unwrap();
    assert!(
        alert_incidents::set_owner_team_if_unset(&org, &incident.id, &team.id)
            .await
            .unwrap()
    );
    incident
}

async fn assert_intent_is_committed(intent: &SendIntent) {
    let events = incident_events::get_rw(&intent.incident.org_id, &intent.incident.id)
        .await
        .unwrap();
    assert!(events.iter().any(|event| matches!(
        &event.event_type,
        IncidentEventType::StakeholderUpdateSent { transition_id, .. }
            if transition_id == &intent.transition_id
    )));
}

fn update(audience: StakeholderAudience) -> StakeholderSendRequest {
    StakeholderSendRequest {
        audience,
        also_status_page: Some(false),
        text: "Checkout unavailable".to_owned(),
    }
}
