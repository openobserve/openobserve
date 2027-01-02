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

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use utoipa::ToSchema;
use zeroize::Zeroizing;

use super::pairing::{MAX_DEVICE_NAME_CHARS, MAX_VERSION_CHARS, MobileSession, sized};
use crate::utils::encryption::{
    EncryptError, SECRET_PREFIX, decode_encryption_key, decrypt_secret_value, encrypt_secret_value,
};

/// `platform` of an iPhone or iPad.
pub const IOS: i16 = 1;

/// A device not seen for longer than this is flagged stale; it keeps ringing (MD-9).
pub const STALE_AFTER_MICROS: i64 = 30 * 24 * 60 * 60 * 1_000_000;

/// Its own HKDF label, so no other secret sealed under the master key shares this subkey.
const PAYLOAD_KEY_HKDF_INFO: &[u8] = b"o2-oncall-push-payload-key-v1";

/// Marks a payload key stored without a master key, as the licence instance key does.
const PLAIN_PREFIX: &str = "plain:";

/// A payload key is 32 random bytes (MD-7).
const PAYLOAD_KEY_BYTES: usize = 32;

/// Fits the `sound` column, a `varchar(255)` on MySQL.
const MAX_SOUND_CHARS: usize = 64;

/// The only `health` schema this server reads (the app's `Health`, `v: 1`).
const HEALTH_VERSION: u32 = 1;

/// The app's check id for notifications being allowed.
const NOTIFICATIONS: &str = "notifications";

/// `ring_through` for a device that never rings out loud.
const RING_NEVER: i16 = 3;

/// The `disabled_reason` of a registration a newer device of its type took over (MD-10).
pub const REPLACED: &str = "replaced";

/// The `disabled_reason` of a registration whose push token stopped being valid.
pub const APP_REMOVED: &str = "app_removed";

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

/// What the device routes answer: a device's metadata, never its session, token or keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct DeviceView {
    /// The row's id, named in the push envelope; a re-register keeps it, a removal ends it.
    pub registration_id: String,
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
    /// Reachable, yet a page will not ring out loud (MD-12).
    pub not_loud: bool,
    /// When the app's session ends, in microseconds; `null` once it is signed out (MD-22).
    pub signs_out_at: Option<i64>,
}

impl DeviceView {
    /// The view of `device` at `now` (micros), with its session's sign-out. [pure] [no-fail]
    pub fn from(device: &PushDevice, signs_out_at: Option<i64>, now: i64) -> Self {
        Self {
            registration_id: device.id.clone(),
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
            stale: device_stale(device, now),
            not_loud: device_not_loud(device),
            signs_out_at,
        }
    }
}

/// The app's health text (its `health.ts`): the failing check ids; other versions are unread.
#[derive(Deserialize)]
struct AppHealth {
    v: u32,
    failing: Vec<String>,
}

/// Endpoint 8's body; the device key is never in it, so it can only come from the session (MD-8).
#[derive(Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RegisterRequest {
    /// 1 iOS, 2 Android.
    pub platform: i16,
    /// `phone` or `tablet`.
    pub device_type: String,
    pub push_token: String,
    /// 32 bytes, base64url; required on create, and on update absent or the stored one (Q6).
    #[serde(default)]
    pub payload_key: Option<String>,
    pub device_name: String,
    pub os_version: String,
    pub app_version: String,
    pub sound: String,
    /// 1 P1–P2, 2 all, 3 never.
    pub ring_through: i16,
    pub critical_alerts: bool,
    /// The app's last phone check, stored as JSON text.
    #[serde(default)]
    #[schema(value_type = Option<Object>)]
    pub health: Option<serde_json::Value>,
}

impl std::fmt::Debug for RegisterRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RegisterRequest")
            .field("platform", &self.platform)
            .field("device_type", &self.device_type)
            .field("device_name", &self.device_name)
            .field("ring_through", &self.ring_through)
            .field("critical_alerts", &self.critical_alerts)
            .finish_non_exhaustive()
    }
}

/// An email endpoint 8 sends the owner (MD-22).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegisterNotice {
    Added,
    RingThroughNever,
    CriticalAlertsOff,
    NotificationsOff,
}

/// Why endpoint 8 refuses a well-formed body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegisterRefusal {
    /// 400: a new registration without a payload key.
    PayloadKeyRequired,
    /// 409: an update naming a payload key other than the stored one (Q6).
    PayloadKeyImmutable,
}

/// The row endpoint 8 writes and the emails it sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisterPlan {
    /// `payload_key` is the stored sealed key on update, empty on create until sealed.
    pub device: PushDevice,
    /// The clear key to seal into `device.payload_key`, only on create.
    pub key_to_seal: Option<String>,
    pub notices: Vec<RegisterNotice>,
}

/// Enabled, verified and not disabled, so a page by push can reach it. [pure][no-fail]
pub fn device_reachable(device: &PushDevice) -> bool {
    device.enabled && device.verified_at.is_some() && device.disabled_reason.is_none()
}

/// Not seen for more than 30 days at `now`; a device never seen is not stale. [pure][no-fail]
pub fn device_stale(device: &PushDevice, now: i64) -> bool {
    device
        .last_seen_at
        .is_some_and(|seen| now.saturating_sub(seen) > STALE_AFTER_MICROS)
}

/// The live rows `verified` takes over: same org, person and type, another id (MD-10). [pure]
pub fn replacement_targets<'a>(
    verified: &PushDevice,
    rows: &'a [PushDevice],
) -> Vec<&'a PushDevice> {
    rows.iter()
        .filter(|d| {
            d.id != verified.id
                && d.org_id == verified.org_id
                && d.user_email.eq_ignore_ascii_case(&verified.user_email)
                && d.device_type == verified.device_type
                && device_reachable(d)
        })
        .collect()
}

/// Reachable, yet silent: ring-through never, iOS without CA, or notifications off. [pure][no-fail]
pub fn device_not_loud(device: &PushDevice) -> bool {
    device_reachable(device)
        && (device.ring_through == RING_NEVER
            || (device.platform == IOS && !device.critical_alerts)
            || health_notifications_off(device.health.as_deref()))
}

/// True iff the stored health is the app's v1 and names `notifications` as failing. [pure][no-fail]
pub fn health_notifications_off(health: Option<&str>) -> bool {
    health
        .and_then(|text| serde_json::from_str::<AppHealth>(text).ok())
        .is_some_and(|h| h.v == HEALTH_VERSION && h.failing.iter().any(|c| c == NOTIFICATIONS))
}

/// The live session's refresh expiry; `None` once it is gone, revoked or expired. [pure][no-fail]
pub fn signs_out_at(session: Option<&MobileSession>, now: i64) -> Option<i64> {
    session
        .filter(|s| s.revoked_at.is_none() && s.refresh_expires_at > now)
        .map(|s| s.refresh_expires_at)
}

/// Endpoint 8's body, or `None` for an unknown field (the device key included) or bad value. [pure]
pub fn parse_register_request(body: &[u8]) -> Option<RegisterRequest> {
    let req: RegisterRequest = serde_json::from_slice(body).ok()?;
    let key_ok = req.payload_key.as_deref().is_none_or(|key| {
        URL_SAFE_NO_PAD
            .decode(key)
            .is_ok_and(|raw| raw.len() == PAYLOAD_KEY_BYTES)
    });
    let valid = key_ok
        && matches!(req.platform, 1 | 2)
        && matches!(req.device_type.as_str(), "phone" | "tablet")
        && (1..=3).contains(&req.ring_through)
        && !req.push_token.is_empty()
        && sized(&req.device_name, MAX_DEVICE_NAME_CHARS)
        && sized(&req.os_version, MAX_VERSION_CHARS)
        && sized(&req.app_version, MAX_VERSION_CHARS)
        && sized(&req.sound, MAX_SOUND_CHARS);
    valid.then_some(req)
}

/// Endpoint 8's row for `session`; `existing` is the stored row with its opened key. [pure]
pub fn register_plan(
    existing: Option<(&PushDevice, &str)>,
    req: &RegisterRequest,
    session: &MobileSession,
    org_id: &str,
    new_id: &str,
    now: i64,
) -> Result<RegisterPlan, RegisterRefusal> {
    let (base, key_to_seal, notices) = match existing {
        None => {
            let key = req
                .payload_key
                .clone()
                .ok_or(RegisterRefusal::PayloadKeyRequired)?;
            (
                new_row(new_id, org_id, session, now),
                Some(key),
                vec![RegisterNotice::Added],
            )
        }
        Some((stored, _)) if req.payload_key.is_none() => {
            (stored.clone(), None, update_notices(stored, req))
        }
        Some((stored, opened)) if req.payload_key.as_deref() == Some(opened) => {
            (stored.clone(), None, update_notices(stored, req))
        }
        Some(_) => return Err(RegisterRefusal::PayloadKeyImmutable),
    };
    let device = PushDevice {
        session_id: Some(session.id.clone()),
        device_public_key: session.device_public_key.clone(),
        platform: req.platform,
        device_type: req.device_type.clone(),
        push_token: req.push_token.clone(),
        device_name: req.device_name.clone(),
        os_version: Some(req.os_version.clone()),
        app_version: Some(req.app_version.clone()),
        sound: req.sound.clone(),
        ring_through: req.ring_through,
        critical_alerts: req.critical_alerts,
        health: req.health.as_ref().map(serde_json::Value::to_string),
        last_seen_at: Some(now),
        updated_at: now,
        ..base
    };
    Ok(RegisterPlan {
        device,
        key_to_seal,
        notices,
    })
}

/// The row to write over `rows`, the person's rows as stored: a returning phone comes on. [pure]
pub fn settle_registration(device: &PushDevice, rows: &[PushDevice]) -> PushDevice {
    let Some(stored) = rows.iter().find(|d| d.id == device.id) else {
        return device.clone();
    };
    let as_stored = PushDevice {
        enabled: stored.enabled,
        verified_at: stored.verified_at,
        disabled_reason: stored.disabled_reason.clone(),
        ..device.clone()
    };
    if !turns_on_again(stored, &device.push_token) {
        return as_stored;
    }
    let on = PushDevice {
        enabled: true,
        disabled_reason: None,
        ..as_stored.clone()
    };
    // Verifying a phone replaces the live ones, so a live one now took this one's place.
    if device_reachable(&on) && !replacement_targets(&on, rows).is_empty() {
        return PushDevice {
            disabled_reason: Some(REPLACED.to_string()),
            ..as_stored
        };
    }
    on
}

/// Whether a new token proves the app is back on a phone that push had lost. [pure][no-fail]
fn turns_on_again(stored: &PushDevice, push_token: &str) -> bool {
    stored.disabled_reason.as_deref() == Some(APP_REMOVED) && stored.push_token != push_token
}

/// A new registration: enabled, never verified, its key sealed later. [pure] [no-fail]
fn new_row(id: &str, org_id: &str, session: &MobileSession, now: i64) -> PushDevice {
    PushDevice {
        id: id.to_string(),
        org_id: org_id.to_string(),
        user_email: session.user_email.clone(),
        install_id: session.install_id.clone(),
        session_id: None,
        platform: 0,
        device_type: String::new(),
        push_token: String::new(),
        payload_key: String::new(),
        device_public_key: String::new(),
        device_name: String::new(),
        os_version: None,
        app_version: None,
        sound: String::new(),
        ring_through: 1,
        critical_alerts: true,
        health: None,
        enabled: true,
        verified_at: None,
        disabled_reason: None,
        last_seen_at: None,
        created_at: now,
        updated_at: now,
    }
}

/// Emails an update owes: ring never, Critical Alerts or notifications newly off. [pure][no-fail]
fn update_notices(stored: &PushDevice, req: &RegisterRequest) -> Vec<RegisterNotice> {
    let mut notices = Vec::new();
    if req.ring_through == 3 && stored.ring_through != 3 {
        notices.push(RegisterNotice::RingThroughNever);
    }
    if stored.critical_alerts && !req.critical_alerts {
        notices.push(RegisterNotice::CriticalAlertsOff);
    }
    let health = req.health.as_ref().map(serde_json::Value::to_string);
    if !health_notifications_off(stored.health.as_deref())
        && health_notifications_off(health.as_deref())
    {
        notices.push(RegisterNotice::NotificationsOff);
    }
    notices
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
    use base64::{
        Engine,
        prelude::{BASE64_STANDARD, BASE64_URL_SAFE_NO_PAD as URL_SAFE_NO_PAD},
    };

    use super::*;
    use crate::meta::oncall::pairing::{MobileSession, SessionDevice};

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
        let json = serde_json::to_value(DeviceView::from(&device(), None, 10)).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        let mut expected = vec![
            "registration_id",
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
            "not_loud",
            "signs_out_at",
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
            assert_eq!(
                DeviceView::from(&d, None, now).stale,
                stale,
                "{last_seen_at:?}"
            );
        }
    }

    /// A6-R2: only a reachable device can be not loud: ring-through never, or iOS without CA.
    #[test]
    fn test_device_not_loud_table() {
        let unverified = |d: PushDevice| PushDevice {
            verified_at: None,
            ..d
        };
        let disabled = |d: PushDevice| PushDevice {
            disabled_reason: Some("app_removed".into()),
            ..d
        };
        let mut cases = vec![];
        for ring_through in [1, 2, 3] {
            for platform in [1, 2] {
                for critical_alerts in [true, false] {
                    let d = PushDevice {
                        ring_through,
                        platform,
                        critical_alerts,
                        ..device()
                    };
                    let want = ring_through == 3 || (platform == 1 && !critical_alerts);
                    cases.push((d.clone(), want));
                    cases.push((unverified(d.clone()), false));
                    cases.push((disabled(d), false));
                }
            }
        }
        let off = Some(r#"{"v":1,"failing":["notifications"]}"#.to_string());
        let quiet = PushDevice {
            health: off.clone(),
            ..device()
        };
        cases.push((quiet.clone(), true));
        cases.push((unverified(quiet.clone()), false));
        cases.push((disabled(quiet), false));
        for (d, want) in cases {
            let why = (d.ring_through, d.platform, d.critical_alerts, d.verified_at);
            let why = (why, d.disabled_reason.clone(), d.health.clone());
            assert_eq!(device_not_loud(&d), want, "{why:?}");
            assert_eq!(DeviceView::from(&d, None, 0).not_loud, want);
        }
    }

    /// A8-R7: only a v1 health naming `notifications` as failing says notifications are off.
    #[test]
    fn test_health_notifications_off_table() {
        for (health, want) in [
            (None, false),
            (Some(r#"{"v":1,"failing":["notifications"]}"#), true),
            (
                Some(r#"{"v":1,"failing":["criticalAlerts","notifications"]}"#),
                true,
            ),
            (Some(r#"{"v":1,"failing":[]}"#), false),
            (Some(r#"{"v":1,"failing":["criticalAlerts","dnd"]}"#), false),
            (Some(r#"{"v":2,"failing":["notifications"]}"#), false),
            (Some(r#"{"failing":["notifications"]}"#), false),
            (Some(r#"{"notifications":"off"}"#), false),
            (Some("not json"), false),
        ] {
            assert_eq!(health_notifications_off(health), want, "{health:?}");
        }
    }

    /// A6-R2: the session's refresh expiry while it is live, else signed out.
    #[test]
    fn test_signs_out_at_table() {
        let now = 100 * DAY;
        let live = MobileSession {
            refresh_expires_at: now + DAY,
            ..session("k1")
        };
        let revoked = MobileSession {
            revoked_at: Some(now - 1),
            ..live.clone()
        };
        let expired = MobileSession {
            refresh_expires_at: now,
            ..live.clone()
        };
        for (session, want, why) in [
            (None, None, "no session"),
            (Some(&revoked), None, "revoked"),
            (Some(&expired), None, "expired at now"),
            (Some(&live), Some(now + DAY), "live"),
        ] {
            assert_eq!(signs_out_at(session, now), want, "{why}");
        }
        let view = DeviceView::from(&device(), Some(now + DAY), now);
        assert_eq!(view.signs_out_at, Some(now + DAY));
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

    fn register_body(extra: &str) -> String {
        format!(
            r#"{{"platform":2,"device_type":"phone","push_token":"tok","device_name":"Pixel 8",
            "os_version":"Android 15","app_version":"1.0.0","sound":"default","ring_through":1,
            "critical_alerts":true{extra}}}"#
        )
    }

    fn payload_key() -> String {
        URL_SAFE_NO_PAD.encode([7u8; 32])
    }

    fn request(extra: &str) -> RegisterRequest {
        parse_register_request(register_body(extra).as_bytes()).unwrap()
    }

    fn session(key: &str) -> MobileSession {
        let device = SessionDevice {
            install_id: "i_1".into(),
            device_name: "Pixel 8".into(),
            platform: 2,
            device_public_key: key.into(),
        };
        MobileSession::issue("s_1", "ana@o2.ai", &device, "o2m.a", "o2mr.r", 1)
    }

    /// A2b-R8: bad fields and a body carrying `device_public_key` are refused.
    #[test]
    fn test_parse_register_request_bounds_every_field() {
        let long = |n: usize| "x".repeat(n);
        let with_key = format!(r#","payload_key":"{}""#, payload_key());
        assert!(parse_register_request(register_body("").as_bytes()).is_some());
        assert!(parse_register_request(register_body(&with_key).as_bytes()).is_some());
        assert!(
            parse_register_request(register_body(r#","health":{"notifications":"on"}"#).as_bytes())
                .is_some()
        );
        let short_key = format!(r#","payload_key":"{}""#, URL_SAFE_NO_PAD.encode([7u8; 31]));
        for (body, why) in [
            (
                register_body(r#","device_public_key":"k""#),
                "device_public_key",
            ),
            (register_body(r#","extra":1"#), "unknown field"),
            (register_body(&short_key), "payload key length"),
            (
                register_body(r#","payload_key":"not base64url!""#),
                "payload key encoding",
            ),
            (
                register_body("").replace("\"phone\"", "\"watch\""),
                "device type",
            ),
            (
                register_body("").replace("\"ring_through\":1", "\"ring_through\":0"),
                "ring through low",
            ),
            (
                register_body("").replace("\"ring_through\":1", "\"ring_through\":4"),
                "ring through high",
            ),
            (
                register_body("").replace("\"platform\":2", "\"platform\":3"),
                "platform",
            ),
            (
                register_body("").replace("\"tok\"", "\"\""),
                "empty push token",
            ),
            (
                register_body("").replace("Pixel 8", &long(65)),
                "device name",
            ),
            (
                register_body("").replace("Android 15", &long(33)),
                "os version",
            ),
            (register_body("").replace("1.0.0", &long(33)), "app version"),
            (register_body("").replace("default", &long(65)), "sound"),
            ("not json".to_string(), "json"),
        ] {
            assert!(parse_register_request(body.as_bytes()).is_none(), "{why}");
        }
    }

    #[test]
    fn test_a_register_request_never_prints_its_secrets() {
        let req = request(&format!(r#","payload_key":"{}""#, payload_key()));
        let printed = format!("{req:?}");
        assert!(
            !printed.contains("tok") && !printed.contains(&payload_key()),
            "{printed}"
        );
    }

    /// A2b-R8: a create needs a payload key and takes both keys and the session from the session.
    #[test]
    fn test_a_create_needs_a_payload_key_and_takes_the_session() {
        assert_eq!(
            register_plan(None, &request(""), &session("k1"), "acme", "d_new", 50),
            Err(RegisterRefusal::PayloadKeyRequired)
        );
        let plan = register_plan(
            None,
            &request(&format!(r#","payload_key":"{}""#, payload_key())),
            &session("k1"),
            "acme",
            "d_new",
            50,
        )
        .unwrap();
        let d = &plan.device;
        assert_eq!(plan.key_to_seal.as_deref(), Some(payload_key().as_str()));
        assert_eq!(
            (
                d.id.as_str(),
                d.org_id.as_str(),
                d.user_email.as_str(),
                d.install_id.as_str()
            ),
            ("d_new", "acme", "ana@o2.ai", "i_1")
        );
        assert_eq!(d.session_id.as_deref(), Some("s_1"));
        assert_eq!(d.device_public_key, "k1");
        assert!(d.enabled && d.verified_at.is_none() && d.disabled_reason.is_none());
        assert_eq!(
            (d.last_seen_at, d.created_at, d.updated_at),
            (Some(50), 50, 50)
        );
        assert_eq!(plan.notices, vec![RegisterNotice::Added]);
    }

    /// A2b-R8, Q6: an update keeps id, key and `verified_at`; it takes the session's device key.
    #[test]
    fn test_an_update_keeps_the_key_and_verification_and_takes_the_new_session() {
        let stored = PushDevice {
            payload_key: "sealed".into(),
            device_public_key: "k_old".into(),
            session_id: Some("s_old".into()),
            push_token: "old-token".into(),
            ..device()
        };
        let existing = Some((&stored, payload_key()));
        let existing = existing.as_ref().map(|(d, k)| (*d, k.as_str()));
        for extra in [
            String::new(),
            format!(r#","payload_key":"{}""#, payload_key()),
        ] {
            let plan = register_plan(
                existing,
                &request(&extra),
                &session("k2"),
                "acme",
                "d_new",
                50,
            )
            .unwrap();
            let d = &plan.device;
            assert_eq!(plan.key_to_seal, None, "{extra}");
            assert_eq!((d.id.as_str(), d.payload_key.as_str()), ("d_1", "sealed"));
            assert_eq!(d.push_token, "tok", "the token may change");
            assert_eq!(d.verified_at, Some(5), "a token change keeps verified_at");
            assert_eq!(d.device_public_key, "k2", "the key comes from the session");
            assert_eq!(d.session_id.as_deref(), Some("s_1"));
            assert_eq!(
                (d.last_seen_at, d.created_at, d.updated_at),
                (Some(50), 1, 50)
            );
        }
        let other = format!(r#","payload_key":"{}""#, URL_SAFE_NO_PAD.encode([8u8; 32]));
        assert_eq!(
            register_plan(
                existing,
                &request(&other),
                &session("k2"),
                "acme",
                "d_new",
                50
            ),
            Err(RegisterRefusal::PayloadKeyImmutable)
        );
    }

    /// O1: a new token turns an app-removed row on, unless another live phone took its pages.
    #[test]
    fn test_settle_registration_table() {
        let row = |reason: Option<&str>, push_token: &str, verified_at| PushDevice {
            enabled: reason.is_none(),
            disabled_reason: reason.map(Into::into),
            push_token: push_token.into(),
            verified_at,
            ..device()
        };
        let other = |device_type: &str, verified_at, enabled| PushDevice {
            id: "d_2".into(),
            install_id: "i_2".into(),
            device_type: device_type.into(),
            verified_at,
            enabled,
            ..device()
        };
        let gone = || row(Some(APP_REMOVED), "old", Some(5));
        let on = (true, None);
        let off = |reason| (false, Some(reason));
        for (stored, rival, want, why) in [
            (gone(), None, on, "a new token"),
            (
                row(Some(APP_REMOVED), "tok", Some(5)),
                None,
                off(APP_REMOVED),
                "the same token",
            ),
            (
                row(Some(REPLACED), "old", Some(5)),
                None,
                off(REPLACED),
                "was replaced",
            ),
            (
                gone(),
                Some(other("phone", Some(9), true)),
                off(REPLACED),
                "a live phone",
            ),
            (
                gone(),
                Some(other("phone", None, true)),
                on,
                "an unverified phone",
            ),
            (
                gone(),
                Some(other("phone", Some(9), false)),
                on,
                "a phone that is off",
            ),
            (
                gone(),
                Some(other("tablet", Some(9), true)),
                on,
                "a live tablet",
            ),
            (
                row(Some(APP_REMOVED), "old", None),
                Some(other("phone", Some(9), true)),
                on,
                "never verified, so never paged",
            ),
            (row(None, "old", Some(5)), None, on, "was on"),
        ] {
            let planned = PushDevice {
                push_token: "tok".into(),
                enabled: false,
                disabled_reason: Some(APP_REMOVED.into()),
                verified_at: None,
                ..device()
            };
            let verified_at = stored.verified_at;
            let rows: Vec<_> = std::iter::once(stored).chain(rival).collect();
            let d = settle_registration(&planned, &rows);
            assert_eq!((d.enabled, d.disabled_reason.as_deref()), want, "{why}");
            assert_eq!(d.verified_at, verified_at, "{why}");
            assert_eq!(d.push_token, "tok", "{why}");
        }
        assert_eq!(settle_registration(&device(), &[]), device(), "a new row");
    }

    /// A2b-R9, A8-R9: emails on create, ring-through never, Critical Alerts or notifications off.
    #[test]
    fn test_register_notices_table() {
        let stored = device();
        let existing = Some((&stored, "k"));
        let never = RegisterRequest {
            ring_through: 3,
            ..request("")
        };
        let off = RegisterRequest {
            critical_alerts: false,
            ..request("")
        };
        let both = RegisterRequest {
            critical_alerts: false,
            ..never.clone()
        };
        let already_never = PushDevice {
            ring_through: 3,
            critical_alerts: false,
            ..device()
        };
        let health_off = r#","health":{"v":1,"failing":["notifications"]}"#;
        let already_off = PushDevice {
            health: Some(r#"{"v":1,"failing":["notifications"]}"#.into()),
            ..device()
        };
        for (existing, req, want, why) in [
            (existing, request(""), vec![], "a plain update"),
            (
                existing,
                never.clone(),
                vec![RegisterNotice::RingThroughNever],
                "ring never",
            ),
            (
                existing,
                off,
                vec![RegisterNotice::CriticalAlertsOff],
                "critical off",
            ),
            (
                existing,
                both.clone(),
                vec![
                    RegisterNotice::RingThroughNever,
                    RegisterNotice::CriticalAlertsOff,
                ],
                "both",
            ),
            (
                Some((&already_never, "k")),
                both,
                vec![],
                "already never and off",
            ),
            (
                existing,
                request(health_off),
                vec![RegisterNotice::NotificationsOff],
                "notifications newly off",
            ),
            (
                Some((&already_off, "k")),
                request(health_off),
                vec![],
                "notifications already off",
            ),
            (
                Some((&already_off, "k")),
                request(""),
                vec![],
                "notifications back on",
            ),
        ] {
            let plan = register_plan(existing, &req, &session("k1"), "acme", "d_new", 50).unwrap();
            assert_eq!(plan.notices, want, "{why}");
        }
    }

    #[test]
    fn test_without_a_master_key_the_key_is_stored_plain() {
        let sealed = seal_payload_key("", "k").unwrap();
        assert_eq!(sealed, "plain:k");
        assert_eq!(open_payload_key("", &sealed).unwrap(), "k");
        assert!(open_payload_key(&master(1), "k").is_err(), "unknown format");
    }

    /// A7-R3, R4, R5, Q1: only the same person's other live device of the type, in the org.
    #[test]
    fn test_replacement_targets_table() {
        let new = PushDevice {
            id: "d_new".into(),
            install_id: "i_new".into(),
            ..device()
        };
        let row = |id: &str, change: fn(&mut PushDevice)| {
            let mut d = PushDevice {
                id: id.into(),
                install_id: format!("i_{id}"),
                ..device()
            };
            change(&mut d);
            d
        };
        let rows = vec![
            new.clone(),
            row("old_phone", |_| {}),
            row("tablet", |d| d.device_type = "tablet".into()),
            row("other_person", |d| d.user_email = "bo@o2.ai".into()),
            row("shared_bo", |d| {
                d.user_email = "bo@o2.ai".into();
                d.install_id = "i_new".into();
            }),
            row("other_org", |d| d.org_id = "beta".into()),
            row("pending", |d| d.verified_at = None),
            row("dead", |d| d.disabled_reason = Some("app_removed".into())),
            row("off", |d| d.enabled = false),
            row("upper_case", |d| d.user_email = "ANA@o2.ai".into()),
        ];
        let got: Vec<&str> = replacement_targets(&new, &rows)
            .into_iter()
            .map(|d| d.id.as_str())
            .collect();
        assert_eq!(got, ["old_phone", "upper_case"]);
        assert_eq!(REPLACED, "replaced");
    }
}
