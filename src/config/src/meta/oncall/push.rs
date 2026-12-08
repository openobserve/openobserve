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

//! Paging by push: who can be reached, and what each device answered.

use std::{cell::RefCell, future::Future};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::device::PushDevice;

tokio::task_local! {
    static PUSHED: RefCell<Vec<PushedDevice>>;
}

/// One device's answer to a push send, kept on the person's delivery row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PushedDevice {
    /// The device row's id, as named in the push envelope.
    pub registration_id: String,
    pub device_name: String,
    /// The relay's wire status for this device, kept as text so a newer value still decodes.
    pub status: String,
}

/// True iff push is on and a device is enabled, verified and not disabled. [pure][no-fail]
pub fn push_reachable(devices: &[PushDevice], push_on: bool) -> bool {
    push_on
        && devices
            .iter()
            .any(|d| d.enabled && d.verified_at.is_some() && d.disabled_reason.is_none())
}

/// Runs `f` and returns the device answers recorded inside it, the last one per device.
pub async fn collect_devices<F: Future>(f: F) -> (F::Output, Vec<PushedDevice>) {
    PUSHED
        .scope(RefCell::new(Vec::new()), async {
            let out = f.await;
            (out, PUSHED.with(|pushed| pushed.take()))
        })
        .await
}

/// Notes one device's answer for the enclosing `collect_devices`; a no-op outside one. [no-fail]
pub fn record_device(pushed: PushedDevice) {
    let _ = PUSHED.try_with(|list| {
        let mut list = list.borrow_mut();
        list.retain(|d| d.registration_id != pushed.registration_id);
        list.push(pushed);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device() -> PushDevice {
        PushDevice {
            id: "d_1".into(),
            org_id: "acme".into(),
            user_email: "ana@o2.ai".into(),
            install_id: "i_1".into(),
            session_id: None,
            platform: 1,
            device_type: "phone".into(),
            push_token: "tok".into(),
            payload_key: "plain:k".into(),
            device_public_key: "pk".into(),
            device_name: "Pixel 8".into(),
            os_version: None,
            app_version: None,
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: Some(5),
            disabled_reason: None,
            last_seen_at: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn pushed(registration_id: &str, status: &str) -> PushedDevice {
        PushedDevice {
            registration_id: registration_id.into(),
            device_name: "Pixel 8".into(),
            status: status.into(),
        }
    }

    /// A3-R1: reachable iff push is on and one device is enabled, verified and not disabled.
    #[test]
    fn test_push_reachable_needs_push_on_and_one_live_verified_device() {
        let live = device();
        let unverified = PushDevice {
            verified_at: None,
            ..device()
        };
        let disabled_reason = PushDevice {
            disabled_reason: Some("app_removed".into()),
            ..device()
        };
        let not_enabled = PushDevice {
            enabled: false,
            ..device()
        };
        let not_loud = PushDevice {
            ring_through: 3,
            critical_alerts: false,
            ..device()
        };
        let cases: &[(&str, Vec<PushDevice>, bool, bool)] = &[
            ("enabled and verified", vec![live.clone()], true, true),
            ("not verified", vec![unverified.clone()], true, false),
            (
                "disabled reason",
                vec![disabled_reason.clone()],
                true,
                false,
            ),
            ("not enabled", vec![not_enabled.clone()], true, false),
            ("push off", vec![live.clone()], false, false),
            ("not loud is reachable", vec![not_loud], true, true),
            ("no devices", vec![], true, false),
            (
                "one live device among dead ones",
                vec![unverified, disabled_reason, not_enabled, live],
                true,
                true,
            ),
        ];
        for (name, devices, push_on, want) in cases {
            assert_eq!(push_reachable(devices, *push_on), *want, "{name}");
        }
    }

    /// A retry re-pushes every device, so the later answer for a device replaces the earlier one.
    #[tokio::test]
    async fn test_collect_devices_keeps_the_last_answer_per_device() {
        let ((), devices) = collect_devices(async {
            record_device(pushed("d_1", "unavailable"));
            record_device(pushed("d_2", "accepted"));
            record_device(pushed("d_1", "accepted"));
        })
        .await;
        assert_eq!(
            devices,
            vec![pushed("d_2", "accepted"), pushed("d_1", "accepted")]
        );
    }

    #[tokio::test]
    async fn test_a_record_outside_a_scope_is_dropped_without_panicking() {
        record_device(pushed("d_1", "accepted"));
        let ((), devices) = collect_devices(async {}).await;
        assert!(devices.is_empty());
    }
}
