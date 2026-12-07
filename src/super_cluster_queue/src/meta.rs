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

use db::enrichment_table::notify_update;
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

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use config::utils::rand::random_hex;
    use infra::mcp_oauth::{ALL_USERS, policy::Switch};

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
    async fn received_policy_keeps_the_larger_at() {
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
    }
}
