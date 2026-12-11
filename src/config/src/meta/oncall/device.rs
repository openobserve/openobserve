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

//! A mobile-app install registered for on-call pages, and the secret-free view of it.

use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use utoipa::ToSchema;
use zeroize::Zeroizing;

use crate::utils::encryption::{
    EncryptError, SECRET_PREFIX, decode_encryption_key, decrypt_secret_value, encrypt_secret_value,
};

/// A device not seen for longer than this is flagged stale; it keeps ringing (MD-9).
pub const STALE_AFTER_MICROS: i64 = 30 * 24 * 60 * 60 * 1_000_000;

/// Its own HKDF label, so no other secret sealed under the master key shares this subkey.
const PAYLOAD_KEY_HKDF_INFO: &[u8] = b"o2-oncall-push-payload-key-v1";

/// Marks a payload key stored without a master key, as the licence instance key does.
const PLAIN_PREFIX: &str = "plain:";

/// One row of `oncall_push_devices`; `payload_key` is sealed except on the replication wire.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PushDevice {
    pub id: String,
    pub org_id: String,
    pub user_email: String,
    pub install_id: String,
    pub session_id: Option<String>,
    /// 1 iOS, 2 Android.
    pub platform: i16,
    /// `phone` or `tablet`.
    pub device_type: String,
    pub push_token: String,
    pub payload_key: String,
    pub device_public_key: String,
    pub device_name: String,
    pub os_version: Option<String>,
    pub app_version: Option<String>,
    pub sound: String,
    /// 1 P1–P2, 2 all, 3 never.
    pub ring_through: i16,
    pub critical_alerts: bool,
    /// JSON text of the last phone check.
    pub health: Option<String>,
    pub enabled: bool,
    pub verified_at: Option<i64>,
    pub disabled_reason: Option<String>,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl std::fmt::Debug for PushDevice {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The token, the keys and the session are secrets (MD-7), so a logged row never shows them.
        f.debug_struct("PushDevice")
            .field("id", &self.id)
            .field("org_id", &self.org_id)
            .field("user_email", &self.user_email)
            .field("install_id", &self.install_id)
            .field("platform", &self.platform)
            .field("device_type", &self.device_type)
            .field("device_name", &self.device_name)
            .field("enabled", &self.enabled)
            .field("verified_at", &self.verified_at)
            .field("last_seen_at", &self.last_seen_at)
            .field("updated_at", &self.updated_at)
            .finish_non_exhaustive()
    }
}

/// What the device routes answer: a device's metadata, never its id, session, token or keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct DeviceView {
    pub install_id: String,
    pub platform: i16,
    pub device_type: String,
    pub device_name: String,
    pub os_version: Option<String>,
    pub app_version: Option<String>,
    pub sound: String,
    pub ring_through: i16,
    pub critical_alerts: bool,
    pub health: Option<String>,
    pub enabled: bool,
    pub verified_at: Option<i64>,
    pub disabled_reason: Option<String>,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
    /// Not seen for more than 30 days; a device never seen is not stale.
    pub stale: bool,
}

impl DeviceView {
    /// The view of `device` at `now` (micros). [pure] [no-fail]
    pub fn from(device: &PushDevice, now: i64) -> Self {
        Self {
            install_id: device.install_id.clone(),
            platform: device.platform,
            device_type: device.device_type.clone(),
            device_name: device.device_name.clone(),
            os_version: device.os_version.clone(),
            app_version: device.app_version.clone(),
            sound: device.sound.clone(),
            ring_through: device.ring_through,
            critical_alerts: device.critical_alerts,
            health: device.health.clone(),
            enabled: device.enabled,
            verified_at: device.verified_at,
            disabled_reason: device.disabled_reason.clone(),
            last_seen_at: device.last_seen_at,
            created_at: device.created_at,
            stale: device
                .last_seen_at
                .is_some_and(|seen| now.saturating_sub(seen) > STALE_AFTER_MICROS),
        }
    }
}

/// Seals a payload key for storage; with no master key it is stored `plain:` (Q2). [pure]
pub fn seal_payload_key(master_b64: &str, key: &str) -> Result<String, EncryptError> {
    if master_b64.is_empty() {
        return Ok(format!("{PLAIN_PREFIX}{key}"));
    }
    encrypt_secret_value(payload_dek(master_b64)?.as_ref(), key)
}

/// Opens a key written by [`seal_payload_key`] under the same master key. [pure]
pub fn open_payload_key(master_b64: &str, stored: &str) -> Result<String, EncryptError> {
    if let Some(plain) = stored.strip_prefix(PLAIN_PREFIX) {
        return Ok(plain.to_string());
    }
    if !stored.starts_with(SECRET_PREFIX) {
        return Err(EncryptError::DecryptionError(
            "the stored payload key has an unknown format".to_string(),
        ));
    }
    if master_b64.is_empty() {
        return Err(EncryptError::DecryptionError(
            "the payload key is sealed and no master encryption key is set".to_string(),
        ));
    }
    decrypt_secret_value(payload_dek(master_b64)?.as_ref(), stored)
}

/// The HKDF-SHA256 subkey of the master key that seals payload keys. [pure]
fn payload_dek(master_b64: &str) -> Result<Zeroizing<[u8; 64]>, EncryptError> {
    let ikm =
        Zeroizing::new(decode_encryption_key(master_b64).map_err(EncryptError::EncryptionError)?);
    let mut okm = Zeroizing::new([0u8; 64]);
    Hkdf::<Sha256>::new(None, &ikm)
        .expand(PAYLOAD_KEY_HKDF_INFO, okm.as_mut())
        .map_err(|e| {
            EncryptError::EncryptionError(format!("payload key derivation failed: {e}"))
        })?;
    Ok(okm)
}

#[cfg(test)]
mod tests {
    use base64::{Engine, prelude::BASE64_STANDARD};

    use super::*;

    const DAY: i64 = 24 * 60 * 60 * 1_000_000;

    fn device() -> PushDevice {
        PushDevice {
            id: "d_1".into(),
            org_id: "acme".into(),
            user_email: "ana@o2.ai".into(),
            install_id: "i_1".into(),
            session_id: Some("sess-secret".into()),
            platform: 1,
            device_type: "phone".into(),
            push_token: "tok-secret".into(),
            payload_key: "payload-secret".into(),
            device_public_key: "pub-secret".into(),
            device_name: "Pixel 8".into(),
            os_version: Some("15".into()),
            app_version: Some("1.0.0".into()),
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: Some(5),
            disabled_reason: None,
            last_seen_at: None,
            created_at: 1,
            updated_at: 2,
        }
    }

    fn master(byte: u8) -> String {
        BASE64_STANDARD.encode([byte; 64])
    }

    #[test]
    fn test_the_view_carries_exactly_the_metadata_keys() {
        let json = serde_json::to_value(DeviceView::from(&device(), 10)).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        let mut expected = vec![
            "install_id",
            "platform",
            "device_type",
            "device_name",
            "os_version",
            "app_version",
            "sound",
            "ring_through",
            "critical_alerts",
            "health",
            "enabled",
            "verified_at",
            "disabled_reason",
            "last_seen_at",
            "created_at",
            "stale",
        ];
        expected.sort_unstable();
        assert_eq!(keys, expected);
    }

    #[test]
    fn test_stale_means_not_seen_for_more_than_30_days() {
        let now = 100 * DAY;
        for (last_seen_at, stale) in [
            (Some(now - 29 * DAY), false),
            (Some(now - 30 * DAY), false),
            (Some(now - 31 * DAY), true),
            (None, false),
        ] {
            let d = PushDevice {
                last_seen_at,
                ..device()
            };
            assert_eq!(DeviceView::from(&d, now).stale, stale, "{last_seen_at:?}");
        }
    }

    #[test]
    fn test_debug_never_shows_the_secrets() {
        let printed = format!("{:?}", device());
        for secret in ["sess-secret", "tok-secret", "payload-secret", "pub-secret"] {
            assert!(!printed.contains(secret), "{printed}");
        }
    }

    #[test]
    fn test_a_sealed_key_opens_only_under_its_master_key() {
        let key = BASE64_STANDARD.encode([9u8; 32]);
        let sealed = seal_payload_key(&master(1), &key).unwrap();

        assert!(sealed.starts_with(SECRET_PREFIX), "{sealed}");
        assert!(!sealed.contains(&key));
        assert_eq!(open_payload_key(&master(1), &sealed).unwrap(), key);
        assert!(open_payload_key(&master(2), &sealed).is_err());
        assert!(open_payload_key("", &sealed).is_err());
    }

    /// Its own subkey: a key sealed straight under the master key must not open as a payload key.
    #[test]
    fn test_the_seal_uses_a_derived_subkey_not_the_master_key() {
        let raw = decode_encryption_key(&master(1)).unwrap();
        let under_master = encrypt_secret_value(&raw, "k").unwrap();
        assert!(open_payload_key(&master(1), &under_master).is_err());
    }

    #[test]
    fn test_without_a_master_key_the_key_is_stored_plain() {
        let sealed = seal_payload_key("", "k").unwrap();
        assert_eq!(sealed, "plain:k");
        assert_eq!(open_payload_key("", &sealed).unwrap(), "k");
        assert!(open_payload_key(&master(1), "k").is_err(), "unknown format");
    }
}
