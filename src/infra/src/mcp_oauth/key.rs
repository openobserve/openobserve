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

use base64::{Engine, prelude::BASE64_STANDARD};
use bytes::Bytes;
use config::utils::{
    encryption::{decrypt_secret_value, encrypt_secret_value},
    json,
    rand::random_bytes,
};
use serde::{Deserialize, Serialize};

use super::{KEY_PREFIX, require_segment};
use crate::{
    db::get_db,
    errors::{Error, Result},
};

const KEY_LEN: usize = 32;

/// `sealed` is the base64 key encrypted under the master key; `plain` is the bare base64 key,
/// stored only while no master key is set. Exactly one of them is non-empty.
#[derive(Serialize, Deserialize)]
struct KeyRecord {
    seq: u64,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    sealed: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    plain: String,
}

#[derive(PartialEq, Eq)]
pub enum RegionKey {
    Ready {
        key: [u8; KEY_LEN],
        stored_plain: bool,
    },
    /// Sealed under a master key that is no longer configured.
    SealedWithoutMasterKey,
}

impl std::fmt::Debug for RegionKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Ready { stored_plain, .. } => {
                write!(f, "Ready {{ stored_plain: {stored_plain} }}")
            }
            Self::SealedWithoutMasterKey => write!(f, "SealedWithoutMasterKey"),
        }
    }
}

/// The region's stored MCP signing key, `None` when no node ever needed one. The inner error is a
/// stored key that can't be read, which a retry won't change.
pub async fn load(region: &str, master_dek: Option<&[u8]>) -> Result<Option<Result<RegionKey>>> {
    require_segment("region", region)?;
    let key = format!("{KEY_PREFIX}{region}");
    // read on the primary, so a lagging replica can't hide the winner's key from a loser
    match get_db().await.get_with_revision_primary(&key).await? {
        Some((stored, revision)) => {
            Ok(Some(read_stored(&key, &stored, revision, master_dek).await))
        }
        None => Ok(None),
    }
}

/// The region's MCP signing key; the first node to start creates it and every other one reads it.
/// Without a master key it is stored plain, and sealed in place once one is set.
pub async fn load_or_create(region: &str, master_dek: Option<&[u8]>) -> Result<RegionKey> {
    if let Some(stored) = load(region, master_dek).await? {
        return stored;
    }
    let key = format!("{KEY_PREFIX}{region}");
    let db = get_db().await;
    let fresh: [u8; KEY_LEN] = random_bytes(KEY_LEN)
        .try_into()
        .map_err(|_| Error::Message("[MCP_OAUTH] random key length".to_string()))?;
    let record = json::to_vec(&record_for(1, &fresh, master_dek)?)?;
    if db.put_if_revision(&key, Bytes::from(record), None).await? {
        return Ok(RegionKey::Ready {
            key: fresh,
            stored_plain: master_dek.is_none(),
        });
    }
    let (stored, revision) = db
        .get_with_revision_primary(&key)
        .await?
        .ok_or_else(|| Error::Message(format!("[MCP_OAUTH] {key} vanished after a lost create")))?;
    read_stored(&key, &stored, revision, master_dek).await
}

async fn read_stored(
    key: &str,
    stored: &[u8],
    revision: u64,
    master_dek: Option<&[u8]>,
) -> Result<RegionKey> {
    let record: KeyRecord = json::from_slice(stored)?;
    if record.plain.is_empty() {
        let Some(dek) = master_dek else {
            return Ok(RegionKey::SealedWithoutMasterKey);
        };
        let b64 = decrypt_secret_value(dek, &record.sealed)
            .map_err(|e| Error::Message(format!("[MCP_OAUTH] unseal region key: {e}")))?;
        return Ok(RegionKey::Ready {
            key: decode(&b64)?,
            stored_plain: false,
        });
    }
    let plain = decode(&record.plain)?;
    let Some(dek) = master_dek else {
        return Ok(RegionKey::Ready {
            key: plain,
            stored_plain: true,
        });
    };
    // the same bytes, sealed, so tokens signed under the plain key keep verifying
    let sealed = json::to_vec(&record_for(record.seq + 1, &plain, Some(dek))?)?;
    if let Err(e) = get_db()
        .await
        .put_if_revision(key, Bytes::from(sealed), Some(revision))
        .await
    {
        log::warn!("[MCP_OAUTH] sealing the region key failed; the next load retries: {e}");
    }
    Ok(RegionKey::Ready {
        key: plain,
        stored_plain: false,
    })
}

fn record_for(seq: u64, key: &[u8; KEY_LEN], master_dek: Option<&[u8]>) -> Result<KeyRecord> {
    let b64 = BASE64_STANDARD.encode(key);
    let Some(dek) = master_dek else {
        return Ok(KeyRecord {
            seq,
            sealed: String::new(),
            plain: b64,
        });
    };
    let sealed = encrypt_secret_value(dek, &b64)
        .map_err(|e| Error::Message(format!("[MCP_OAUTH] seal region key: {e}")))?;
    Ok(KeyRecord {
        seq,
        sealed,
        plain: String::new(),
    })
}

fn decode(b64: &str) -> Result<[u8; KEY_LEN]> {
    BASE64_STANDARD
        .decode(b64)
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .ok_or_else(|| Error::Message("[MCP_OAUTH] region key is not 32 bytes".to_string()))
}

#[cfg(test)]
mod tests {
    use config::utils::{
        delegation::{MCP_FAM, McpClaims, TOKEN_VERSION, effective_mcp_keys, sign_mcp, verify_mcp},
        rand::random_hex,
    };

    use super::*;
    use crate::db::create_table;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn region_key_created_once() {
        create_table().await.unwrap();
        for dek in [Some(random_bytes(64)), None] {
            let region = format!("test_{}", random_hex(6));
            let (a, b) = tokio::join!(
                tokio::spawn(load_or_create_owned(region.clone(), dek.clone())),
                tokio::spawn(load_or_create_owned(region.clone(), dek.clone())),
            );
            let loaded = a.unwrap().unwrap();
            assert_eq!(loaded, b.unwrap().unwrap(), "both racers hold one key");
            assert_eq!(
                load_or_create(&region, dek.as_deref()).await.unwrap(),
                loaded
            );
            let RegionKey::Ready { key, stored_plain } = loaded else {
                panic!("{loaded:?}");
            };
            assert_eq!(stored_plain, dek.is_none());
            let record = stored(&region).await;
            assert_eq!(record.plain.is_empty(), dek.is_some());
            assert!(!record.sealed.contains(&BASE64_STANDARD.encode(key)));
        }
    }

    /// Sealing keeps the key bytes, so a token signed before still verifies; without the master
    /// key again, the sealed key reads as unavailable rather than failing.
    #[tokio::test]
    async fn plain_key_is_sealed_once_a_master_key_is_set() {
        create_table().await.unwrap();
        let region = format!("test_{}", random_hex(6));
        let RegionKey::Ready { key: before, .. } = load_or_create(&region, None).await.unwrap()
        else {
            panic!("no plain key");
        };
        let now = config::utils::time::now_micros() / 1_000_000;
        let token = sign_mcp(&effective_mcp_keys(&before, "", "").unwrap(), &claims(now));
        let dek = random_bytes(64);
        let sealed = load_or_create(&region, Some(&dek)).await.unwrap();
        assert_eq!(
            sealed,
            RegionKey::Ready {
                key: before,
                stored_plain: false
            }
        );
        let record = stored(&region).await;
        assert!(record.plain.is_empty() && !record.sealed.is_empty());
        let RegionKey::Ready { key: after, .. } =
            load_or_create(&region, Some(&dek)).await.unwrap()
        else {
            panic!("no sealed key");
        };
        assert!(verify_mcp(&effective_mcp_keys(&after, "", "").unwrap(), &token, now).is_ok());
        let unsealed = load_or_create(&region, None).await.unwrap();
        assert_eq!(unsealed, RegionKey::SealedWithoutMasterKey);
        assert!(
            load_or_create(&region, Some(&random_bytes(64)))
                .await
                .is_err()
        );
    }

    async fn load_or_create_owned(region: String, dek: Option<Vec<u8>>) -> Result<RegionKey> {
        load_or_create(&region, dek.as_deref()).await
    }

    async fn stored(region: &str) -> KeyRecord {
        let key = format!("{KEY_PREFIX}{region}");
        let value = get_db().await.get_if_exists(&key).await.unwrap().unwrap();
        json::from_slice(&value).unwrap()
    }

    fn claims(now: i64) -> McpClaims {
        json::from_value(json::json!({
            "v": TOKEN_VERSION, "fam": MCP_FAM, "sub": "u_01", "org": "o", "aud": "a",
            "region": "r", "grant": "g", "grant_at": 0, "client": "c", "scope": "s",
            "iat": now, "exp": now + 60, "jti": "j",
        }))
        .unwrap()
    }
}
