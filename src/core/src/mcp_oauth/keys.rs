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

//! The region's MCP signing keys and the O2 issuer, shared by `/oauth/*` and the token check.

use std::sync::atomic::{AtomicBool, Ordering};

use config::utils::{
    delegation::{Keys, effective_mcp_keys, retired_mcp_keys},
    encryption::decode_encryption_key,
};
use infra::mcp_oauth::key::RegionKey;
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use tokio::sync::OnceCell;

use super::register;

/// Loaded once per node on first use; a failure leaves it empty, so the next call retries.
static KEYS: OnceCell<Keys> = OnceCell::const_new();
/// Set when the region key is sealed under a master key that is no longer configured.
static SEALED_WITHOUT_MASTER_KEY: AtomicBool = AtomicBool::new(false);

/// A load failure is an error, which every caller answers with 503.
pub async fn keys() -> anyhow::Result<&'static Keys> {
    KEYS.get_or_try_init(load_keys).await
}

/// The O2 issuer while the flag is on, for discovery, the 401 header and every token's `aud`.
pub fn o2_issuer() -> Option<String> {
    let cfg = config::get_config();
    super::issuer(&cfg.common.web_url, &cfg.common.base_uri)
}

/// Fixes the keys a test signs with, before anything loads them.
#[cfg(any(test, feature = "test-utils"))]
pub async fn seed(keys: Keys) -> &'static Keys {
    KEYS.get_or_init(|| async { keys }).await
}

/// Loads the keys at startup, so a sealed key without its master key turns MCP OAuth off before
/// the first request; any other failure is retried on first use.
pub async fn preload() {
    if let Err(e) = keys().await {
        log::warn!("[MCP_OAUTH] signing key not loaded at startup; the first request retries: {e}");
    }
}

/// False once the region key turned out sealed under a master key that is no longer set.
pub fn key_usable() -> bool {
    !SEALED_WITHOUT_MASTER_KEY.load(Ordering::Relaxed)
}

/// A super cluster without `O2_SUPER_CLUSTER_REGION` runs as region `default`.
pub fn region() -> String {
    let region = &get_o2_config().super_cluster.region;
    if region.is_empty() {
        "default".to_string()
    } else {
        region.clone()
    }
}

/// An `O2_MCP_SIGNING_KEY` override needs no stored key; otherwise the region key is created on
/// first use, sealed under the master key when one is set.
async fn load_keys() -> anyhow::Result<Keys> {
    let o2 = get_o2_config();
    let signing = &o2.mcp_oauth.signing_key;
    let stored = if signing.is_empty() {
        let master = match o2.encryption.master_key.as_str() {
            "" => None,
            key => Some(decode_encryption_key(key).map_err(anyhow::Error::msg)?),
        };
        match infra::mcp_oauth::key::load_or_create(&region(), master.as_deref()).await? {
            RegionKey::Ready { key, stored_plain } => {
                if stored_plain {
                    log::warn!(
                        "[MCP_OAUTH] the MCP signing key is stored unencrypted in the meta store; set O2_MASTER_ENCRYPTION_KEY to encrypt it"
                    );
                }
                key.to_vec()
            }
            RegionKey::SealedWithoutMasterKey => {
                SEALED_WITHOUT_MASTER_KEY.store(true, Ordering::Relaxed);
                log::warn!(
                    "[MCP_OAUTH] MCP OAuth is off: the MCP signing key is encrypted, but O2_MASTER_ENCRYPTION_KEY is not set; set it again, or set O2_MCP_SIGNING_KEY"
                );
                anyhow::bail!(
                    "the MCP signing key is encrypted and O2_MASTER_ENCRYPTION_KEY is unset"
                );
            }
        }
    } else {
        Vec::new()
    };
    let replaced = if signing.is_empty() {
        None
    } else {
        replaced_region_key().await?
    };
    let keys = effective_mcp_keys(&stored, signing, &o2.mcp_oauth.signing_key_previous)?;
    let retired = retired_mcp_keys(&o2.mcp_oauth.client_id_keys_retired, replaced.as_deref())?;
    register::set_retired_keys(retired);
    Ok(keys)
}

/// The stored key an `O2_MCP_SIGNING_KEY` replaced. One that cannot be unsealed only makes the apps
/// that registered under it register again, so it never stops the override from working.
async fn replaced_region_key() -> anyhow::Result<Option<Vec<u8>>> {
    let master = match get_o2_config().encryption.master_key.as_str() {
        "" => None,
        key => decode_encryption_key(key).ok(),
    };
    match infra::mcp_oauth::key::load(&region(), master.as_deref()).await? {
        Some(Ok(RegionKey::Ready { key, .. })) => Ok(Some(key.to_vec())),
        Some(Ok(RegionKey::SealedWithoutMasterKey)) | None => Ok(None),
        Some(Err(e)) => {
            log::warn!(
                "[MCP_OAUTH] apps registered before O2_MCP_SIGNING_KEY was set must register again: {e}"
            );
            Ok(None)
        }
    }
}
