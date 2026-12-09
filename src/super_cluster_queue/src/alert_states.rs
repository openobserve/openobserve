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

//! Applies alert run-state writes replicated from the region that evaluated.
//!
//! Everything here goes through `infra::table` on purpose. The publishing
//! wrapper is one layer up, in the `db` crate's alert-state module, and it
//! exposes the very same function names — so routing an apply through it would
//! look identical at the call site and re-broadcast every write, leaving the
//! regions handing each one around forever.
//!
//! Applies are idempotent because the queue redelivers: the state upsert is
//! last-write-wins by primary key, transitions are identified by
//! `(alert_id, group_key, at)`, and the deletes are deletes.

use config::meta::alerts::{grouping::TouchedGroupPlan, state::StateTouch};
use infra::{
    errors::{Error, Result},
    table,
};
use o2_enterprise::enterprise::super_cluster::queue::{AlertStateMessage, Message, MessageType};

/// What one message on the `alert_states` key asks this region to apply.
#[derive(Debug, PartialEq)]
enum Replicated {
    Write(Box<AlertStateMessage>),
    Touch(StateTouch),
    TouchedPlan(TouchedGroupPlan),
}

pub(crate) async fn process(msg: Message) -> Result<()> {
    match decode(msg)? {
        Replicated::Write(write) => process_msg(*write).await?,
        // A touch for a row this region lacks writes nothing; the next full row brings it.
        Replicated::Touch(touch) => {
            if !table::alert_states::touch(&touch).await? {
                log::debug!(
                    "[SUPER_CLUSTER:sync] alert {}: touch skipped, no rollup row or a newer one",
                    touch.alert_id
                );
            }
        }
        Replicated::TouchedPlan(touched) => {
            if !table::alert_states::persist_touched_group_plan(&touched)
                .await?
                .written
            {
                log::debug!(
                    "[SUPER_CLUSTER:sync] alert {}: touched plan dropped, alert missing or not grouped",
                    touched.alert_id
                );
            }
        }
    }
    Ok(())
}

fn decode(msg: Message) -> Result<Replicated> {
    match msg.message_type {
        MessageType::AlertStatesTable => Ok(Replicated::Write(Box::new(msg.try_into()?))),
        MessageType::AlertStateTouch => Ok(Replicated::Touch(crate::payload(&msg)?)),
        MessageType::AlertGroupPlanTouch => Ok(Replicated::TouchedPlan(crate::payload(&msg)?)),
        _ => {
            log::error!(
                "[SUPER_CLUSTER:DB] Invalid message: type: {:?}, key: {}",
                msg.message_type,
                msg.key
            );
            Err(Error::Message("Invalid message type".to_string()))
        }
    }
}

async fn process_msg(msg: AlertStateMessage) -> Result<()> {
    match msg {
        AlertStateMessage::Persist { update, ledger } => {
            // The availability ledger (S-16) rides this message because it
            // rides the same transaction on the writing side. `ledger` is
            // `None` for every grouped or unmeasured evaluation, and for any
            // message published by a region that predates the ledger.
            table::alert_states::persist(&update, ledger.as_ref()).await?;
        }
        AlertStateMessage::PersistGroupPlan { alert_id, plan } => {
            // The plan re-reads the alert's `multi_alert` opt-in against THIS
            // region's `alerts` table, so a plan that outran its alert row is
            // dropped rather than stranding group rows under an alert this
            // region has never heard of. It converges on the next evaluation.
            table::alert_states::persist_group_plan(
                &plan,
                &alert_id,
                table::alert_states::PlanApply::Replica,
            )
            .await?;
        }
        AlertStateMessage::AdvanceDeliveryState {
            alert_id,
            group_key,
            episode,
            outcome,
            mint_episode_id,
            incident_id,
        } => {
            // A refused guard is not an error here: this region's row had already
            // moved on, which is what the guard is for. The mint still lands.
            table::alert_states::advance_delivery_state(
                &alert_id,
                &group_key,
                episode,
                outcome,
                mint_episode_id.as_deref(),
                incident_id.as_deref(),
            )
            .await?;
        }
        AlertStateMessage::DeleteGroups {
            alert_id,
            group_keys,
        } => {
            table::alert_states::delete_groups(&alert_id, &group_keys).await?;
        }
        AlertStateMessage::DeleteAllGroups { alert_id } => {
            table::alert_states::delete_all_groups(&alert_id).await?;
        }
        AlertStateMessage::DeleteByAlert { alert_id } => {
            table::alert_states::delete_by_alert(&alert_id).await?;
            // The alert's availability ledger goes with it, the same way the
            // deleting region drops it beside its own state delete. It rides
            // this message rather than one of its own: both are one step of the
            // alert's lifecycle, and a ledger surviving its alert would keep
            // claiming coverage for something that no longer exists.
            table::alert_eval_intervals::delete_by_alert(&alert_id).await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::super_cluster::queue::{
        AlertStateMessage, Message, MessageType,
    };

    use super::*;

    fn touch_message(message_type: MessageType, value: Option<Vec<u8>>) -> Message {
        Message::new(
            "/alert_states/".to_string(),
            value.map(Into::into),
            None,
            false,
            message_type,
        )
    }

    fn a_touch() -> StateTouch {
        config::utils::json::from_str(
            r#"{"alert_id":"alert-1",
                "stamps":{"last_outcome_at":2000,"level_at":2000,"last_seen":2000}}"#,
        )
        .unwrap()
    }

    fn a_touched_plan() -> TouchedGroupPlan {
        config::utils::json::from_str(
            r#"{"alert_id":"alert-1","plan":{"updates":[],"evicted":[]},
                "touch":{"at":2000,"seen_since":1000}}"#,
        )
        .unwrap()
    }

    #[test]
    fn each_touch_type_decodes_into_its_own_payload() {
        let touch = config::utils::json::to_vec(&a_touch()).unwrap();
        let plan = config::utils::json::to_vec(&a_touched_plan()).unwrap();

        assert_eq!(
            decode(touch_message(
                MessageType::AlertStateTouch,
                Some(touch.clone())
            ))
            .unwrap(),
            Replicated::Touch(a_touch())
        );
        assert_eq!(
            decode(touch_message(
                MessageType::AlertGroupPlanTouch,
                Some(plan.clone())
            ))
            .unwrap(),
            Replicated::TouchedPlan(a_touched_plan())
        );
        // One type's payload under the other's byte must not be applied as something else.
        assert!(decode(touch_message(MessageType::AlertStateTouch, Some(plan))).is_err());
        assert!(decode(touch_message(MessageType::AlertGroupPlanTouch, Some(touch))).is_err());
    }

    #[test]
    fn a_touch_with_a_malformed_or_missing_payload_is_an_error_not_a_panic() {
        for value in [Some(b"not json".to_vec()), None] {
            assert!(decode(touch_message(MessageType::AlertStateTouch, value.clone())).is_err());
            assert!(decode(touch_message(MessageType::AlertGroupPlanTouch, value)).is_err());
        }
    }

    #[tokio::test]
    async fn a_message_from_another_table_is_rejected() {
        // Unlike `alerts.rs` there is no legacy `meta` fallback to hand a
        // stranger to: a message that reaches this processor with the wrong
        // type is a routing bug and must be surfaced, not swallowed.
        //
        // The payload is a perfectly good alert-state write, so only the type
        // check can reject it — a processor that decoded first and asked
        // questions later would apply it.
        let payload = config::utils::json::to_vec(&AlertStateMessage::DeleteByAlert {
            alert_id: "alert-1".to_string(),
        })
        .unwrap();
        let msg = Message::new(
            "/alert_states/".to_string(),
            Some(payload.into()),
            None,
            false,
            MessageType::Put,
        );
        let err = process(msg).await.unwrap_err();
        assert!(
            err.to_string().contains("Invalid message type"),
            "expected the type check to reject it, got: {err}"
        );
    }

    #[tokio::test]
    async fn a_malformed_payload_is_an_error_not_a_panic() {
        let msg = Message::new(
            "/alert_states/".to_string(),
            Some(b"not json".to_vec().into()),
            None,
            false,
            MessageType::AlertStatesTable,
        );
        assert!(process(msg).await.is_err());
    }

    #[tokio::test]
    async fn a_payload_less_message_is_an_error_not_a_panic() {
        let msg = Message::new(
            "/alert_states/".to_string(),
            None,
            None,
            false,
            MessageType::AlertStatesTable,
        );
        assert!(process(msg).await.is_err());
    }

    /// AC-P2.1.6
    #[test]
    fn a_state_message_from_an_older_region_has_no_firing_cycle_and_matches_no_ack() {
        use config::meta::alerts::{
            ack::AlertAck,
            state::{AlertState, StateUpdate},
        };

        let mut state = AlertState::empty("alert-1", "");
        state.firing_started_at = Some(1_000);
        let mut value = config::utils::json::to_value(AlertStateMessage::Persist {
            update: StateUpdate {
                state: Some(state),
                transition: None,
            },
            ledger: None,
        })
        .unwrap();
        let text = value.to_string();
        assert!(
            text.contains("firing_started_at"),
            "today's region sends it"
        );
        strip_key(&mut value, "firing_started_at");

        let msg = Message::new(
            "/alert_states/".to_string(),
            Some(config::utils::json::to_vec(&value).unwrap().into()),
            None,
            false,
            MessageType::AlertStatesTable,
        );
        let AlertStateMessage::Persist { update, .. } = msg.try_into().unwrap() else {
            panic!("decoded as another variant");
        };
        let decoded = update.state.unwrap().firing_started_at;
        assert_eq!(decoded, None);
        let ack = AlertAck {
            firing_started_at: 1_000,
            ..Default::default()
        };
        assert!(
            !ack.in_force_for(decoded),
            "no ack may match an unknown firing"
        );
    }

    fn strip_key(value: &mut config::utils::json::Value, key: &str) {
        match value {
            config::utils::json::Value::Object(map) => {
                map.remove(key);
                map.values_mut().for_each(|v| strip_key(v, key));
            }
            config::utils::json::Value::Array(items) => {
                items.iter_mut().for_each(|v| strip_key(v, key));
            }
            _ => {}
        }
    }

    /// The one hazard this file exists to avoid.
    ///
    /// The publish lives one layer up, in `db`, because `infra` cannot reach
    /// the enterprise crate at all (`o2_enterprise` depends on `infra`, so the
    /// reverse edge would be a cycle). Applying a replicated write through that
    /// upper layer would publish it straight back out and the clusters would
    /// hand the same write around forever. The two layers expose the same
    /// function names, so the mistake is invisible at the call site — hence
    /// this guard.
    #[test]
    fn the_processor_applies_below_the_publishing_layer() {
        let source = include_str!("alert_states.rs");
        // Assembled at runtime; spelling these out as literals would put them
        // in this file and make the assertions fail on themselves.
        let db_layer = ["db", "alerts"].join("::");
        let publish_fn = ["queue", "alert_states"].join("::");

        assert!(
            !source.contains(&db_layer),
            "{db_layer} publishes what it writes; applying through it loops"
        );
        assert!(
            !source.contains(&publish_fn),
            "the processor must never publish: applying a replicated write \
             would re-broadcast it"
        );
    }
}
