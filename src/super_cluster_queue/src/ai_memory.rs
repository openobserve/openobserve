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

//! Applies AI memory changes from another region; the newest head wins and the loser stays in
//! history. Logs never carry a user id or memory text.

use infra::errors::{Error, Result};
use o2_enterprise::enterprise::super_cluster::queue::{AiMemoryMessage, Message, MessageType};

pub(crate) async fn process(msg: Message) -> Result<()> {
    if msg.message_type != MessageType::AiMemoryTable {
        log::error!(
            "[SUPER_CLUSTER:DB] Invalid message for ai_memory: type: {:?}",
            msg.message_type
        );
        return Err(Error::Message("Invalid message type".to_string()));
    }
    // Before decoding: an error would redeliver a message this region is only meant to drop.
    if !db::ai_memory_replication::MEMORY_REPLICATION_ENABLED {
        return Ok(());
    }
    let msg = AiMemoryMessage::try_from(msg)?;
    // The region that made the change recorded it; a default search reads every region.
    db::ai_memory_replication::apply_replicated(msg).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::{meta::ai::memory::MemoryScope, utils::time::now_micros};

    use super::*;

    #[tokio::test]
    async fn a_message_of_another_table_is_rejected_before_it_is_decoded() {
        let msg = Message::new(
            "/ai_memory/acme/org/".to_string(),
            Some(bytes::Bytes::from_static(b"{}")),
            None,
            false,
            MessageType::SystemSettingsTable,
        );
        assert!(process(msg).await.is_err());
    }

    fn incoming(body: Vec<u8>) -> Message {
        Message::new(
            "/ai_memory/acme/org/".to_string(),
            Some(bytes::Bytes::from(body)),
            None,
            false,
            MessageType::AiMemoryTable,
        )
    }

    #[tokio::test]
    async fn while_replication_is_off_a_message_is_acked_and_dropped() {
        assert!(process(incoming(b"not a memory".to_vec())).await.is_ok());
        if config::get_config().common.meta_store != "sqlite" {
            eprintln!("skipped: writes only to a SQLite meta store");
            return;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let org = format!("memory_off_{}", now_micros());
        let put = AiMemoryMessage::Put(Box::new(config::meta::ai::memory::MemoryReplica {
            org: org.clone(),
            scope: MemoryScope::Org,
            scope_key: String::new(),
            content: "from eu".into(),
            op_id: Some("op-1".into()),
            updated_by: "user:u1".into(),
            updated_at: 2,
            region: "eu-1".into(),
            settings: Default::default(),
            revisions: vec![],
        }));
        assert!(
            process(incoming(serde_json::to_vec(&put).unwrap()))
                .await
                .is_ok()
        );
        let conn = infra::db::get_orm_client_rw().await;
        let keys = infra::table::ai_memory::list_keys_with(conn, &org).await;
        assert!(keys.unwrap().is_empty());
    }
}
