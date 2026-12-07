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

use infra::errors::{Error, Result};
use o2_enterprise::enterprise::super_cluster::queue::{Message, MessageType};

const OWNERSHIP_PREFIX: &str = "/org_domain_ownership/";

/// Sign-in bindings, links, invite proofs, refusals and domain owners, which apply by version,
/// not blindly.
pub(crate) fn handles(key: &str) -> bool {
    matches!(
        key.split('/').nth(1),
        Some(
            "sso_binding"
                | "sso_link"
                | "sso_invite_proof"
                | "sso_refused"
                | "org_domain_ownership"
        )
    )
}

pub(crate) async fn process(msg: Message) -> Result<()> {
    let value = match msg.message_type {
        MessageType::Put => msg.value,
        MessageType::Delete(_) => None,
        _ => {
            log::error!(
                "[SUPER_CLUSTER:SSO] Invalid message: type: {:?}, key: {}",
                msg.message_type,
                msg.key
            );
            return Err(Error::Message("Invalid message type".to_string()));
        }
    };
    let key = msg.key.as_str();
    if db::sso_resync::is_request(key) {
        return db::sso_resync::answer(key)
            .await
            .map_err(|e| Error::Message(format!("recording the resync {key} failed: {e}")));
    }
    let applied = match key.split('/').nth(1) {
        Some("sso_binding") => db::sso_binding::apply_replica(key, value).await,
        Some("sso_link") => db::sso_link::apply_replica(key, value).await,
        Some("sso_invite_proof") => db::sso_invite_proof::apply_replica(key, value).await,
        Some("sso_refused") => db::sso_refused::apply_replica(key, value).await,
        _ => apply_ownership(key, value).await,
    };
    applied.map_err(|e| Error::Message(format!("applying {key} failed: {e}")))
}

/// Applies an org's domain row under the domain's lock, like a local write, then has every node
/// re-read it.
async fn apply_ownership(key: &str, value: Option<bytes::Bytes>) -> anyhow::Result<()> {
    use infra::table::org_domain_ownership::{Replica, Stamp, apply_replica};

    let Some((org_id, domain)) = key
        .strip_prefix(OWNERSHIP_PREFIX)
        .and_then(|rest| rest.split_once('/'))
    else {
        anyhow::bail!("not an org domain ownership key");
    };
    // A region on an older build sends the bare row, or a delete, with no stamp.
    let incoming = match value {
        Some(value) => match config::utils::json::from_slice::<Replica>(&value) {
            Ok(replica) => replica,
            Err(_) => Replica {
                stamp: Stamp::default(),
                row: Some(config::utils::json::from_slice(&value)?),
            },
        },
        None => Replica {
            stamp: Stamp::default(),
            row: None,
        },
    };
    let keys = [db::sso_lock::LockKey::Domain(domain)];
    let applied = apply_replica(org_id, domain, incoming);
    if !db::sso_lock::serialized(&keys, applied).await? {
        return Ok(());
    }
    let coordinator = infra::coordinator::get_coordinator().await;
    coordinator
        .put(key, bytes::Bytes::new(), true, None)
        .await?;
    Ok(())
}
