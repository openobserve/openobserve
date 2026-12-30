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

use db::{enrichment_table::notify_update, organization::ORG_SETTINGS_KEY_PREFIX};
use infra::{
    errors::{Error, Result},
    mcp_oauth::policy,
    table::enrichment_tables::ENRICHMENT_TABLE_META_STREAM_STATS_KEY,
};
use o2_enterprise::enterprise::super_cluster::queue::{Message, MessageType};

pub(crate) async fn process(msg: Message) -> Result<()> {
    if super::sso::handles(&msg.key) {
        return super::sso::process(msg).await;
    }
    if policy::handles(&msg.key) {
        return receive_mcp_policy(msg).await;
    }
    if let (MessageType::Put, Some(org_id), Some(value)) =
        (&msg.message_type, setting_org(&msg.key), &msg.value)
    {
        return db::organization::put_received_setting(org_id, value)
            .await
            .map_err(|e| Error::Message(e.to_string()));
    }
    let db = infra::db::get_db().await;
    match msg.message_type {
        MessageType::Put => {
            db.put(&msg.key, msg.value.unwrap(), msg.need_watch, None)
                .await?;
            // hack: notify the nodes to update the meta table stats
            if msg.key.starts_with(ENRICHMENT_TABLE_META_STREAM_STATS_KEY) {
                log::debug!("enrichment table meta stream stats key: {}", msg.key);
                let key_parts = msg.key.split('/').collect::<Vec<&str>>();
                if key_parts.len() != 4 {
                    log::error!(
                        "enrichment table meta stream stats key is not valid: {}",
                        msg.key
                    );
                    return Ok(());
                }
                // Format is /enrichment_table_meta_stream_stats/{org_id}/{name}
                let org_id = key_parts[2];
                let name = key_parts[3];
                if let Err(e) = notify_update(org_id, name).await {
                    log::error!(
                        "super cluster meta queue enrichment table notify_update error: {e:?}"
                    );
                }
            }
        }
        MessageType::Delete(with_prefix) => {
            db.delete(&msg.key, with_prefix, msg.need_watch, None)
                .await?;
            if msg.key.starts_with(ENRICHMENT_TABLE_META_STREAM_STATS_KEY) {
                log::debug!("enrichment table meta stream stats key: {}", msg.key);
                let key_parts = msg.key.split('/').collect::<Vec<&str>>();
                if key_parts.len() != 4 {
                    log::error!(
                        "enrichment table meta stream stats delete key is not valid: {}",
                        msg.key
                    );
                    return Ok(());
                }
                // Format is /enrichment_table_meta_stream_stats/{org_id}/{name}
                // We need to delete the db data for enrichment table because it is deleted
                let org_id = key_parts[2];
                let name = key_parts[3];
                if let Err(e) =
                    enrichment_data::enrichment::storage::database::delete(org_id, name).await
                {
                    log::error!("delete enrichment table db data error: {e:?}");
                }
            }
        }
        _ => {
            log::error!(
                "[SUPER_CLUSTER:DB] Invalid message: type: {:?}, key: {}",
                msg.message_type,
                msg.key
            );
            return Err(Error::Message("Invalid message type".to_string()));
        }
    }
    Ok(())
}

/// Merged by the larger `at`, never put blindly. No writer sends a delete, and cut-offs only grow.
async fn receive_mcp_policy(msg: Message) -> Result<()> {
    match (&msg.message_type, msg.value) {
        (MessageType::Put, Some(value)) => policy::apply_received(&msg.key, value).await,
        (MessageType::Delete(_), _) => {
            log::debug!("[SUPER_CLUSTER:DB] dropping a delete of {}", msg.key);
            Ok(())
        }
        (message_type, _) => {
            log::error!(
                "[SUPER_CLUSTER:DB] Invalid MCP policy message: type: {message_type:?}, key: {}",
                msg.key
            );
            Err(Error::Message("Invalid message type".to_string()))
        }
    }
}

/// The org of an org settings key, whose rows are merged on receipt rather than put blindly.
fn setting_org(key: &str) -> Option<&str> {
    key.strip_prefix(ORG_SETTINGS_KEY_PREFIX)?.strip_prefix('/')
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use common::meta::organization::OrganizationSetting;
    use config::utils::{json, rand::random_hex};
    use infra::mcp_oauth::{ALL_USERS, policy::Switch};
    use o2_enterprise::enterprise::autoobserve::org_mode::{AoOrgSettings, Pause, Via};

    use super::*;

    fn message(key: &str, value: Option<&'static str>, message_type: MessageType) -> Message {
        Message::new(
            key.to_string(),
            value.map(Bytes::from),
            None,
            false,
            message_type,
        )
    }

    #[tokio::test]
    async fn received_policy_and_settings_keep_the_newer_value() {
        infra::db::create_table().await.unwrap();
        let org = format!("org_{}", random_hex(6));
        let mcp = policy::switch_key(&org, Switch::Mcp).unwrap();
        let web = policy::switch_key(&org, Switch::WebApps).unwrap();
        let all = policy::not_before_key(&org, ALL_USERS).unwrap();
        let put = |key: &str, value| message(key, Some(value), MessageType::Put);
        process(put(&mcp, r#"{"on":false,"at":20}"#)).await.unwrap();
        let local = db::mcp_policy::put_switch(&org, Switch::Mcp, true, 10)
            .await
            .unwrap();
        assert_eq!(local, 21, "a local write lands after the received one");
        for msg in [
            put(&mcp, r#"{"on":false,"at":15}"#),
            put(&web, r#"{"on":false,"at":5}"#),
            put(&all, r#"{"at":7}"#),
            put(&all, r#"{"at":3}"#),
            message(&mcp, None, MessageType::Delete(false)),
            message(&all, None, MessageType::Delete(true)),
        ] {
            process(msg).await.unwrap();
        }
        let got = policy::user_policy(&org, "u_01", "a@b.example")
            .await
            .unwrap();
        assert!(got.mcp, "region A's later local write stays");
        assert!(
            !got.web_apps && got.local_apps,
            "each switch keeps its own value"
        );
        assert_eq!(got.not_before_all, 7, "the larger cut-off stays");

        let setting = format!("{ORG_SETTINGS_KEY_PREFIX}/{org}");
        let section = |revision, paused: Option<(i64, &str)>, mode_set_at_us| AoOrgSettings {
            revision,
            paused: paused.map(|(at_us, by)| Pause {
                by: by.to_string(),
                at_us,
                via: Via::Web,
                reason: None,
            }),
            mode_set_at_us,
            ..Default::default()
        };
        let row = |autoobserve, scrape_interval| {
            let row = OrganizationSetting {
                scrape_interval,
                autoobserve,
                ..Default::default()
            };
            let value = Bytes::from(json::to_vec(&row).unwrap());
            Message::new(setting.clone(), Some(value), None, true, MessageType::Put)
        };
        // Equal revisions: paused, then the later timestamp, then the larger section wins.
        for (scrape, (incoming, kept)) in [
            ((5, None, None), (5, None)),
            ((4, None, None), (5, None)),
            ((6, None, None), (6, None)),
            ((6, Some((10, "a")), None), (6, Some((10, "a")))),
            ((6, None, Some(99)), (6, Some((10, "a")))),
            ((6, Some((5, "a")), None), (6, Some((10, "a")))),
            ((6, Some((10, "b")), None), (6, Some((10, "b")))),
            ((6, Some((10, "a")), None), (6, Some((10, "b")))),
        ]
        .into_iter()
        .enumerate()
        {
            let (revision, paused, mode_set_at_us) = incoming;
            let scrape = u32::try_from(scrape).unwrap();
            process(row(section(revision, paused, mode_set_at_us), scrape))
                .await
                .unwrap();
            let got = db::organization::read_org_setting_primary(&org)
                .await
                .unwrap();
            let pause = got.autoobserve.paused.map(|p| (p.at_us, p.by));
            assert_eq!(
                (got.autoobserve.revision, pause, got.scrape_interval),
                (kept.0, kept.1.map(|(at, by)| (at, by.to_string())), scrape),
                "row {scrape}: the winning AutoObserve section stays, and the rest is the row's"
            );
        }
    }
}
