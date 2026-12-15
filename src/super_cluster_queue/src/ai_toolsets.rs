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

//! Applies AI toolset writes from another region; the newest write wins and secrets stay local.

use infra::errors::{Error, Result};
use o2_enterprise::enterprise::super_cluster::queue::{AiToolsetMessage, Message, MessageType};

pub(crate) async fn process(msg: Message) -> Result<()> {
    if msg.message_type != MessageType::AiToolsetsTable {
        log::error!(
            "[SUPER_CLUSTER:DB] Invalid message: type: {:?}, key: {}",
            msg.message_type,
            msg.key
        );
        return Err(Error::Message("Invalid message type".to_string()));
    }
    let msg = AiToolsetMessage::try_from(msg)?;
    // The region that made the change recorded it; a default search reads every region.
    db::ai_toolsets::apply_replicated(msg).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_message_of_another_table_is_rejected_before_it_is_decoded() {
        let msg = Message::new(
            "/ai_toolsets/acme/dd".to_string(),
            Some(bytes::Bytes::from_static(b"{}")),
            None,
            false,
            MessageType::SystemSettingsTable,
        );
        assert!(process(msg).await.is_err());
    }
}
