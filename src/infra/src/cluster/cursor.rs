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

//! Selects the one node that runs a periodic job, through a record `<offset micros>;<node uuid>`.
//! The node named there runs the job while it is alive; the lock covers only the takeover.

use bytes::Bytes;
use config::cluster::LOCAL_NODE;

use super::get_node_by_uuid;
use crate::{
    db::get_db,
    dist_lock,
    errors::{Error, Result},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClaimDecision {
    Skip,
    Owned,
    Claim,
}

/// The offset and the node of the cursor; a missing or malformed record is `(0, "")`.
pub async fn get(key: &str) -> Result<(i64, String)> {
    let stored = get_db().await.get_if_exists(key).await?;
    Ok(stored
        .map(|value| parse_cursor(key, &value))
        .unwrap_or_default())
}

/// The cursor and the node that held it before, or `None` while another live node holds it.
pub async fn claim(key: &str) -> Result<Option<(i64, String)>> {
    let (offset, owner) = get(key).await?;
    match claim_decision(&owner, &LOCAL_NODE.uuid, node_alive(&owner).await) {
        ClaimDecision::Skip => Ok(None),
        ClaimDecision::Owned => Ok(Some((offset, owner))),
        ClaimDecision::Claim => {
            let locker = dist_lock::lock(key, 0).await?;
            let claimed = claim_locked(key).await;
            if let Err(e) = dist_lock::unlock(&locker).await {
                log::warn!("[CLUSTER] cursor {key}: claim unlock failed: {e}");
            }
            claimed
        }
    }
}

/// Moves the cursor only while this node holds it at `from`, so a node that lost it cannot write.
pub async fn advance(key: &str, from: i64, to: i64) -> Result<()> {
    let ((offset, owner), revision) = get_primary(key).await?;
    if owner != LOCAL_NODE.uuid || offset != from || to < from {
        return Err(Error::Message(format!(
            "cursor {key} is at {offset} on node {owner:?}, refused to move it from {from} to {to}"
        )));
    }
    put_own(key, to, revision).await
}

/// Decides again on a read under the lock, as another node may have claimed meanwhile.
async fn claim_locked(key: &str) -> Result<Option<(i64, String)>> {
    let ((offset, owner), revision) = get_primary(key).await?;
    let decision = claim_decision(&owner, &LOCAL_NODE.uuid, node_alive(&owner).await);
    if decision == ClaimDecision::Skip {
        return Ok(None);
    }
    put_own(key, offset, revision).await?;
    Ok(Some((offset, owner)))
}

fn claim_decision(node: &str, local: &str, node_alive: bool) -> ClaimDecision {
    if node.is_empty() {
        ClaimDecision::Claim
    } else if node == local {
        ClaimDecision::Owned
    } else if node_alive {
        ClaimDecision::Skip
    } else {
        ClaimDecision::Claim
    }
}

/// An entry on this process's own http and grpc address is a former incarnation: no live peer can
/// listen there, and the health check that should drop it is answered by this process.
async fn node_alive(node: &str) -> bool {
    !node.is_empty()
        && node != LOCAL_NODE.uuid
        && get_node_by_uuid(node).await.is_some_and(|owner| {
            owner.is_alive()
                && (owner.http_addr != LOCAL_NODE.http_addr
                    || owner.grpc_addr != LOCAL_NODE.grpc_addr)
        })
}

/// From the primary, as a replica can miss the claim another node has just written.
async fn get_primary(key: &str) -> Result<((i64, String), Option<u64>)> {
    let stored = get_db().await.get_with_revision_primary(key).await?;
    Ok(stored
        .map(|(value, revision)| (parse_cursor(key, &value), Some(revision)))
        .unwrap_or_default())
}

async fn put_own(key: &str, offset: i64, revision: Option<u64>) -> Result<()> {
    let value = Bytes::from(format!("{offset};{}", LOCAL_NODE.uuid));
    if get_db().await.put_if_revision(key, value, revision).await? {
        Ok(())
    } else {
        Err(Error::Message(format!(
            "cursor {key} changed before this node wrote {offset}"
        )))
    }
}

fn parse_cursor(key: &str, value: &[u8]) -> (i64, String) {
    let value = String::from_utf8_lossy(value);
    let value = value.trim();
    // the first `Db::put` of a key commits an empty value before the real one
    if value.is_empty() {
        return (0, String::new());
    }
    let (offset, node) = value.split_once(';').unwrap_or((value, ""));
    match offset.parse::<i64>() {
        Ok(offset) if offset >= 0 => (offset, node.to_string()),
        _ => {
            log::warn!("[CLUSTER] cursor {key}: malformed value {value:?}, treating as unset");
            (0, String::new())
        }
    }
}

#[cfg(test)]
mod tests {
    use config::meta::cluster::{Node, NodeStatus};

    use super::*;
    use crate::db::{NO_NEED_WATCH, create_table};

    const PEER_HTTP: &str = "http://192.0.2.7:15080";
    const PEER_GRPC: &str = "http://192.0.2.7:15081";

    fn node(uuid: &str, name: &str, http_addr: &str, grpc_addr: &str) -> Node {
        Node {
            uuid: uuid.into(),
            name: name.into(),
            http_addr: http_addr.into(),
            grpc_addr: grpc_addr.into(),
            // the health check test drops Online nodes it cannot reach from the shared cache
            status: NodeStatus::Prepare,
            ..Default::default()
        }
    }

    async fn store(key: &str, value: &str) {
        let value = Bytes::from(value.to_string());
        let db = get_db().await;
        db.put(key, value, NO_NEED_WATCH, None).await.unwrap();
    }

    #[test]
    fn test_parse_cursor() {
        for (value, offset, node) in [
            ("1700000000000000;node-a", 1_700_000_000_000_000, "node-a"),
            ("42;", 42, ""),
            ("42", 42, ""),
            ("", 0, ""),
            ("abc;node", 0, ""),
            (";node", 0, ""),
            ("-5;node", 0, ""),
            ("1.5;node", 0, ""),
        ] {
            let got = parse_cursor("/cursor", value.as_bytes());
            assert_eq!(got, (offset, node.to_string()), "{value:?}");
        }
    }

    #[test]
    fn test_claim_decision_four_cases() {
        assert_eq!(claim_decision("", "me", false), ClaimDecision::Claim);
        assert_eq!(claim_decision("me", "me", true), ClaimDecision::Owned);
        assert_eq!(claim_decision("other", "me", true), ClaimDecision::Skip);
        assert_eq!(claim_decision("other", "me", false), ClaimDecision::Claim);
    }

    #[tokio::test]
    async fn test_claim_owner_liveness() {
        let me = LOCAL_NODE.name.as_str();
        let (local_http, local_grpc) = (&LOCAL_NODE.http_addr, &LOCAL_NODE.grpc_addr);
        assert!(!me.is_empty() && local_http != PEER_HTTP);
        let cases = [
            ("", None, ClaimDecision::Claim),
            (
                "former-self",
                Some(node("former-self", me, local_http, local_grpc)),
                ClaimDecision::Claim,
            ),
            ("gone", None, ClaimDecision::Claim),
            (
                "same-name-peer",
                Some(node("same-name-peer", me, PEER_HTTP, PEER_GRPC)),
                ClaimDecision::Skip,
            ),
            (
                "peer",
                Some(node("peer", "peer-host", PEER_HTTP, PEER_GRPC)),
                ClaimDecision::Skip,
            ),
            (
                "stopped-peer",
                Some(Node {
                    status: NodeStatus::Offline,
                    ..node("stopped-peer", "stopped-host", PEER_HTTP, PEER_GRPC)
                }),
                ClaimDecision::Claim,
            ),
        ];
        for (_, entry, _) in &cases {
            if let Some(entry) = entry {
                crate::cluster::add_node_to_cache(entry.clone()).await;
            }
        }
        for (owner, _, want) in cases {
            let got = claim_decision(owner, &LOCAL_NODE.uuid, node_alive(owner).await);
            assert_eq!(got, want, "owner {owner:?}");
        }
    }

    #[tokio::test]
    async fn the_cursor_is_claimed_unless_another_live_node_holds_it() {
        create_table().await.unwrap();
        let peer = node("live-peer", "peer-host", PEER_HTTP, PEER_GRPC);
        crate::cluster::add_node_to_cache(peer).await;
        let me = LOCAL_NODE.uuid.as_str();
        let key = format!("/cursor/claim_{}", config::ider::uuid());

        assert_eq!(get(&key).await.unwrap(), (0, String::new()));
        assert_eq!(claim(&key).await.unwrap(), Some((0, String::new())));
        assert_eq!(get(&key).await.unwrap(), (0, me.to_string()));
        for (stored, offset, owner, holder) in [
            ("", 0, "", me),
            ("abc;live-peer", 0, "", me),
            ("100;", 100, "", me),
            (&format!("100;{me}"), 100, me, me),
            ("100;gone-peer", 100, "gone-peer", me),
            ("100;live-peer", 100, "live-peer", "live-peer"),
        ] {
            store(&key, stored).await;
            let claimed = claim(&key).await.unwrap();
            let want = (holder == me).then(|| (offset, owner.to_string()));
            assert_eq!(claimed, want, "{stored:?}");
            let left = get(&key).await.unwrap();
            assert_eq!(left, (offset, holder.to_string()), "{stored:?}");
        }
        // The peer claimed while this node waited for the lock.
        assert_eq!(claim_locked(&key).await.unwrap(), None);
    }

    #[tokio::test]
    async fn stale_owner_cannot_claim_or_regress_offset_after_takeover() {
        create_table().await.unwrap();
        let me = LOCAL_NODE.uuid.as_str();
        let key = format!("/cursor/takeover_{}", config::ider::uuid());
        claim(&key).await.unwrap();
        advance(&key, 0, 100).await.unwrap();
        advance(&key, 100, 100).await.unwrap();
        let (_, stale) = get_primary(&key).await.unwrap();
        for (stored, from, to) in [
            (format!("100;{me}"), 0, 300),
            (format!("100;{me}"), 100, 50),
            ("200;new".to_string(), 100, 300),
            ("200;new".to_string(), 200, 300),
            ("0".to_string(), 0, 300),
            (String::new(), 0, 300),
        ] {
            store(&key, &stored).await;
            assert!(advance(&key, from, to).await.is_err(), "{stored:?}");
            let left = get_db().await.get(&key).await.unwrap();
            assert_eq!(left, stored, "{from} to {to}");
        }
        store(&key, "200;new").await;
        assert!(put_own(&key, 300, stale).await.is_err());
        assert_eq!(get(&key).await.unwrap(), (200, "new".to_string()));
    }
}
