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

use std::collections::BTreeMap;

use anyhow::Context;
use config::meta::{
    alerts::{
        incidents::{IncidentEvent, IncidentEventType, IncidentSeverity, LinkState},
        merge::MergeRecord,
        priority::AlertPriority,
    },
    oncall::{
        ResponderRole,
        response::{ChannelPost, ChannelPostStage},
    },
    triggers::{Trigger, TriggerStatus},
};
use infra::{
    db::get_orm_client_rw,
    scheduler,
    table::{
        alert_incidents::{self, Episode},
        entity::alert_incidents::Model,
        incident_events, incident_links, oncall_responses,
    },
};
use o2_enterprise::enterprise::oncall::{self, escalation, notify::web_root};
use sea_orm::{DatabaseTransaction, TransactionTrait};

use super::super::{
    ClusterIncidentTurns, IncidentTurns, TurnFence, incident_page_url, resolve_follow_ups,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change {
    Merge,
    Unmerge,
}

struct Notice<'a> {
    source: &'a str,
    target: &'a str,
    actor: &'a str,
    transition: &'a str,
    change: Change,
}

impl<'a> Notice<'a> {
    fn of(event: &'a IncidentEventType) -> Option<Self> {
        let (source, target, actor, transition, change) = match event {
            IncidentEventType::Merged {
                source,
                target,
                actor,
                transition_id,
            } => (source, target, actor, transition_id, Change::Merge),
            IncidentEventType::Unmerged {
                source,
                target,
                actor,
                transition_id,
            } => (source, target, actor, transition_id, Change::Unmerge),
            _ => return None,
        };
        Some(Self {
            source,
            target,
            actor,
            transition,
            change,
        })
    }

    fn link_state(&self) -> LinkState {
        match self.change {
            Change::Merge => LinkState::Confirmed,
            Change::Unmerge => LinkState::Undone,
        }
    }

    fn post(&self, org: &str, source: &Model, target: &Model) -> ChannelPost {
        let title = match self.change {
            Change::Merge => format!(
                "{} merged into {} by {}; you are added as responder",
                label(source),
                label(target),
                self.actor,
            ),
            Change::Unmerge => format!(
                "{} was restored after unmerging from {} by {}",
                label(source),
                label(target),
                self.actor,
            ),
        };
        let incident = match self.change {
            Change::Merge => self.target,
            Change::Unmerge => self.source,
        };
        ChannelPost {
            key: format!("incident-move:{}", self.transition),
            stage: ChannelPostStage::Paged,
            url: incident_page_url(&web_root(), "", org, incident),
            body: title.clone(),
            title,
        }
    }
}

pub(super) fn is_move(data: &str) -> bool {
    serde_json::from_str::<IncidentEventType>(data).is_ok_and(|event| Notice::of(&event).is_some())
}

pub(super) async fn handle(claim: &Trigger, key: &str) -> anyhow::Result<()> {
    let event: IncidentEventType = serde_json::from_str(&claim.data)?;
    let notice = Notice::of(&event).context("Invalid incident move notice")?;
    anyhow::ensure!(
        key.split_once(':') == Some((notice.target, notice.transition)),
        "Incident move notice does not match the scheduler key"
    );
    let org = &claim.org;
    let turn = ClusterIncidentTurns.take(org, notice.source).await?;
    let mut finished = claim.clone();
    let result = apply(&mut finished, &notice, event.clone(), turn.fence.as_ref()).await;
    turn.end().await;
    result?;

    finished.status = TriggerStatus::Completed;
    scheduler::complete_claim(finished).await?;
    Ok(())
}

async fn apply(
    claim: &mut Trigger,
    notice: &Notice<'_>,
    event: IncidentEventType,
    fence: &dyn TurnFence,
) -> anyhow::Result<()> {
    let org = claim.org.clone();
    infra::race_point!("incident_notify.s42_before_delivery_fence");
    let txn = get_orm_client_rw().await.begin().await?;
    alert_incidents::lock_move_transition(&txn, &org, notice.source).await?;
    if !scheduler::write_claim_data(claim, &claim.data).await? {
        return Ok(());
    }
    let (Some(source), Some(target)) = (
        alert_incidents::get_with(&txn, &org, notice.source).await?,
        alert_incidents::get_with(&txn, &org, notice.target).await?,
    ) else {
        return Ok(());
    };
    if source.security_case || target.security_case {
        return Ok(());
    }
    let Some((record, timestamp)) = active_record(&txn, &org, notice, &source).await? else {
        return Ok(());
    };
    infra::race_point!("incident_notify.s42_delivery_validated");
    let episode = Episode::of(&source);
    if notice.change == Change::Merge {
        crate::alerts::rca_turn::cancel_rca_run_in_episode(
            &org,
            notice.source,
            notice.actor,
            Some(episode.clone()),
        )
        .await?;
    }
    if oncall::is_enabled() {
        deliver(claim, notice, &source, &target, &record).await?;
        if notice.change == Change::Merge {
            escalation::close_merged_incident_pages(
                &org,
                notice.source,
                &episode,
                &record.source_oncall_response_ids,
                notice.actor,
            )
            .await?;
        }
    }
    if notice.change == Change::Merge {
        finish_source(&org, notice, &source, &episode, fence).await?;
    }
    let event = IncidentEvent {
        timestamp,
        seq: 0,
        event_type: event,
    };
    for incident in [notice.source, notice.target] {
        crate::incidents::send_incident_event_trigger(&org, incident, event.clone()).await?;
    }
    txn.commit().await?;
    Ok(())
}

async fn active_record(
    txn: &DatabaseTransaction,
    org: &str,
    notice: &Notice<'_>,
    source: &Model,
) -> anyhow::Result<Option<(MergeRecord, i64)>> {
    if source.merged_into_id.as_deref() != (notice.change == Change::Merge).then_some(notice.target)
    {
        return Ok(None);
    }
    let Some(link) = incident_links::get_merge_link(txn, org, notice.source, notice.target).await?
    else {
        return Ok(None);
    };
    if link.state != notice.link_state().as_str() {
        return Ok(None);
    }
    let events = incident_events::get_with(txn, org, notice.source).await?;
    let latest = events
        .iter()
        .rev()
        .filter_map(|event| Some((Notice::of(&event.event_type)?, event.timestamp)))
        .find(|(event, _)| event.source == notice.source);
    let Some((_, timestamp)) = latest.filter(|(event, _)| event.transition == notice.transition)
    else {
        return Ok(None);
    };
    let body = link
        .merge_record
        .context("Incident move has no merge record")?;
    Ok(Some((serde_json::from_str(&body)?, timestamp)))
}

async fn deliver(
    claim: &mut Trigger,
    notice: &Notice<'_>,
    source: &Model,
    target: &Model,
    record: &MergeRecord,
) -> anyhow::Result<()> {
    let org = &claim.org;
    let post = notice.post(org, source, target);
    let priority = AlertPriority::from(
        source
            .severity
            .parse::<IncidentSeverity>()
            .unwrap_or_default(),
    );
    if notice.change == Change::Unmerge {
        if let Some(team) = record.source_owner_team_id.as_deref() {
            deliver_to_team(claim, team, priority, &post, true).await?;
        }
        return Ok(());
    }

    let origin = oncall_responses::open_pages_held_by_incident(org, notice.target)
        .await?
        .into_iter()
        .find(|page| page.responder_role == ResponderRole::Owner);
    let mut teams: BTreeMap<String, bool> = record
        .source_owner_team_id
        .iter()
        .map(|team| (team.clone(), false))
        .collect();
    for id in &record.source_oncall_response_ids {
        if let Some(page) = oncall_responses::get(org, id).await?
            && let Some(team) = page.team_id
        {
            *teams.entry(team).or_default() |= page.closed_at.is_none();
        }
    }
    for (team, page_is_open) in teams {
        if let Some(origin) = &origin
            && origin.team() != team.as_str()
        {
            anyhow::ensure!(
                escalation::page_merge_team(claim, origin, notice.transition, &team, &post).await?,
                "No delivery configured for incident move notice to team {team}",
            );
        } else {
            deliver_to_team(claim, &team, priority, &post, page_is_open).await?;
        }
    }
    Ok(())
}

async fn deliver_to_team(
    claim: &mut Trigger,
    team: &str,
    priority: AlertPriority,
    post: &ChannelPost,
    required: bool,
) -> anyhow::Result<()> {
    let sent = escalation::post_incident_move_notice(claim, team, priority, post).await?;
    anyhow::ensure!(
        !required || sent,
        "No delivery configured for incident move notice to team {team}"
    );
    Ok(())
}

async fn finish_source(
    org: &str,
    notice: &Notice<'_>,
    source: &Model,
    episode: &Episode,
    fence: &dyn TurnFence,
) -> anyhow::Result<()> {
    if alert_incidents::get_rw(org, notice.source)
        .await?
        .is_none_or(|row| Episode::of(&row) != *episode)
    {
        return Ok(());
    }
    let repairs = resolve_follow_ups(
        org,
        notice.source,
        notice.actor,
        source.muted_by_downtime_id.is_some(),
        episode,
        source.resolved_by.as_deref(),
        fence,
    )
    .await?;
    let unfinished = repairs.unfinished();
    anyhow::ensure!(
        unfinished.is_empty(),
        "Merge follow-ups still pending: {}",
        unfinished.join(", ")
    );
    Ok(())
}

fn label(row: &Model) -> String {
    row.number
        .map_or_else(|| row.id.clone(), |number| format!("INC-{number}"))
}

#[cfg(test)]
mod tests {
    use config::{
        meta::{
            alerts::{housekeeping::HousekeepingKind, recovery::RecoveryEvent},
            triggers::TriggerModule,
        },
        utils::time::now_micros,
    };
    use infra::{race::Barriers, table::entity::alert_states};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use sea_orm::{ActiveModelTrait, Set};
    use serde_json::json;

    use super::*;
    use crate::alerts::incidents::{declare::tests::initialize_meta_store, resolve_alert_firing};

    const ACTOR: &str = "responder@example.test";
    const BEFORE_FENCE: &str = "incident_notify.s42_before_delivery_fence";
    const VALIDATED: &str = "incident_notify.s42_delivery_validated";

    struct Fixture {
        org: String,
        source: String,
        target: String,
        at: i64,
        alert: String,
    }

    impl Fixture {
        async fn postgres() -> bool {
            std::env::var("ZO_META_STORE").as_deref() == Ok("postgres")
                && initialize_meta_store().await
        }

        async fn merged(overlap: bool) -> Self {
            let org = format!("s42-{}", config::ider::uuid());
            let at = now_micros() - 10;
            let alert = config::ider::generate();
            let create = || alert_incidents::create(&org, "P2", json!({}), "AlertId", at, None);
            let source = create().await.unwrap().id;
            let target = create().await.unwrap().id;
            for (incident, fired_at) in [(&source, at), (&target, at + 1)] {
                alert_incidents::add_alert_to_incident(
                    incident, &alert, "Errors", "internal", fired_at, "alert_id",
                )
                .await
                .unwrap();
                alert_incidents::add_alert_to_incident(
                    incident, "other", "Other", "internal", fired_at, "alert_id",
                )
                .await
                .unwrap();
            }
            if overlap {
                alert_incidents::add_alert_to_incident(
                    &target, &alert, "Errors", "internal", at, "alert_id",
                )
                .await
                .unwrap();
            }
            alert_states::ActiveModel {
                alert_id: Set(alert.clone()),
                group_key: Set(String::new()),
                episode_id: Set(Some("episode".to_owned())),
                episode_opened_at: Set(Some(at)),
                episode_incident_id: Set(Some(source.clone())),
                ..Default::default()
            }
            .insert(get_orm_client_rw().await)
            .await
            .unwrap();
            alert_incidents::merge_incidents(&org, &source, &target, false, ACTOR)
                .await
                .unwrap();
            Self {
                org,
                source,
                target,
                at,
                alert,
            }
        }

        async fn unmerge(&self) {
            alert_incidents::unmerge_incident(&self.org, &self.source, None, ACTOR)
                .await
                .unwrap();
        }

        async fn recover(&self, named: &str) {
            let event: RecoveryEvent = serde_json::from_value(json!({
                "org_id": self.org,
                "alert_id": self.alert,
                "group_key": "",
                "episode_id": "episode",
                "incident_id": named,
                "opened_at": self.at,
                "recovered_at": self.at + 2,
                "emitted_at": self.at + 2,
                "last_notified_level": null,
                "group_labels": null,
            }))
            .unwrap();
            resolve_alert_firing(&event, true).await.unwrap();
        }

        async fn recovered_firings(&self, incident: &str) -> Vec<i64> {
            alert_incidents::get_incident_alerts_rw(incident)
                .await
                .unwrap()
                .into_iter()
                .filter(|row| row.resolved_at == Some(self.at + 2))
                .map(|row| row.alert_fired_at)
                .collect()
        }

        async fn claim(&self) -> (String, Trigger) {
            let events = incident_events::get_rw(&self.org, &self.source)
                .await
                .unwrap();
            let notice = events
                .iter()
                .find_map(|event| Notice::of(&event.event_type))
                .unwrap();
            let module = TriggerModule::IncidentHousekeeping;
            let module_key =
                HousekeepingKind::Notify(notice.target.to_owned(), notice.transition.to_owned())
                    .key();
            scheduler::update_status(
                &self.org,
                module,
                &module_key,
                TriggerStatus::Processing,
                0,
                None,
            )
            .await
            .unwrap();
            let claim = scheduler::get(&self.org, module, &module_key)
                .await
                .unwrap();
            (key, claim)
        }
    }

    #[tokio::test]
    async fn s42_captured_recovery_follows_merge_and_unmerge_preserves_the_firing() {
        if !Fixture::postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            for overlap in [false, true] {
                let fixture = Fixture::merged(overlap).await;
                fixture.recover(&fixture.source).await;
                assert_eq!(
                    fixture.recovered_firings(&fixture.target).await,
                    [fixture.at]
                );
                fixture.unmerge().await;
                assert_eq!(
                    fixture.recovered_firings(&fixture.source).await,
                    [fixture.at]
                );
                let remaining = fixture.recovered_firings(&fixture.target).await;
                assert_eq!(remaining, overlap.then_some(fixture.at).as_slice());
            }
        })
        .await;
    }

    #[tokio::test]
    async fn s42_recovery_captured_on_target_follows_unmerged_firings() {
        if !Fixture::postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let fixture = Fixture::merged(false).await;
            fixture.unmerge().await;
            fixture.recover(&fixture.target).await;
            assert_eq!(
                fixture.recovered_firings(&fixture.source).await,
                [fixture.at]
            );
            assert_eq!(
                fixture.recovered_firings(&fixture.target).await,
                [fixture.at + 1]
            );
        })
        .await;
    }

    #[tokio::test]
    async fn s42_unmerge_fences_claimed_merge_notice() {
        if !Fixture::postgres().await {
            return;
        }
        with_incidents_v2(true, async {
            let fixture = Fixture::merged(false).await;
            let (key, claim) = fixture.claim().await;
            let race = Barriers::new();
            race.arm(BEFORE_FENCE, 2).arm(VALIDATED, 1);
            let unmerge = async {
                while race.arrived(BEFORE_FENCE) == 0 {
                    tokio::task::yield_now().await;
                }
                fixture.unmerge().await;
                race.wait(BEFORE_FENCE).await;
            };
            let (worked, ()) = tokio::join!(race.run(handle(&claim, &key)), unmerge);
            worked.unwrap();
            assert_eq!(race.arrived(VALIDATED), 0);
            let stored = scheduler::get(&claim.org, claim.module, &claim.module_key)
                .await
                .unwrap();
            assert_eq!(stored.status, TriggerStatus::Completed);
        })
        .await;
    }
}
