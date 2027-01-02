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

//! Paging by push: who can be reached, what each device answered, and what the phone reports back.

use std::{cell::RefCell, collections::BTreeSet, future::Future};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    device::{IOS, PushDevice, device_not_loud, device_reachable, device_stale},
    policy::Channel,
    response::{Response, ResponseEvent, ResponseEventKind},
};

/// The relay's wire status for a device that took a push.
pub const ACCEPTED: &str = "accepted";

/// A receipt shows how long after the delivery it came only within this many seconds (Q6).
pub const MAX_RECEIPT_LATENCY_SECS: i64 = 600;

/// What an org may show of a page on a locked phone, as `oncall_lock_screen` stores it (MP-15).
pub const LOCK_SCREEN_CONTENTS: [&str; 3] = ["full", "title", "none"];

/// The lock-screen content of an org that never chose one.
pub const DEFAULT_LOCK_SCREEN: &str = "full";

/// How long a test id verifies the phone it was pushed to (A4-R9, Q2).
pub const TEST_ID_TTL_MICROS: i64 = 10 * 60 * 1_000_000;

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
    /// On a phone's report, the `at` of the delivery it is about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sent_at: Option<i64>,
}

/// One member's phones in an org as the Members page shows them (A6-R3).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PushSummary {
    pub devices: u32,
    /// Devices a page by push reaches on their own.
    pub verified: u32,
    pub not_loud: u32,
    pub signed_out: u32,
    /// Reachable devices not seen for more than 30 days; they still ring (MD-9).
    pub stale: u32,
    /// The earliest sign-out among devices still signed in, in microseconds.
    pub signs_out_at: Option<i64>,
}

/// What the app reports about one push on endpoint 11.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptEvent {
    Delivered,
    Rang,
    /// The person said a test push rang; never for a page.
    Confirmed,
}

/// What reached a phone, as a `DeviceReceipt` entry stores it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reached {
    Delivered,
    Rang,
}

impl Reached {
    /// The device status on the entry. [pure][no-fail]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Delivered => "delivered",
            Self::Rang => "rang",
        }
    }
}

/// The push a receipt is about.
#[derive(Clone, PartialEq, Eq)]
pub enum ReceiptTarget {
    Page(String),
    /// A test push's id, a bearer secret for ten minutes, so `Debug` never prints it.
    Test(String),
}

impl std::fmt::Debug for ReceiptTarget {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Page(id) => f.debug_tuple("Page").field(id).finish(),
            Self::Test(_) => f.write_str("Test(..)"),
        }
    }
}

/// Endpoint 11's body, decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub registration_id: String,
    pub target: ReceiptTarget,
    pub event: ReceiptEvent,
    /// Unix milliseconds in server time.
    pub at_ms: i64,
}

/// Endpoint 11's body as sent: exactly one of `response_id` and `test_id`.
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ReceiptRequest {
    pub registration_id: String,
    #[serde(default)]
    pub response_id: Option<String>,
    #[serde(default)]
    pub test_id: Option<String>,
    pub event: ReceiptEvent,
    /// Unix milliseconds in server time.
    pub at: i64,
}

/// Endpoint 12's body.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PhoneAckRequest {
    pub registration_id: String,
    pub response_id: String,
}

/// Endpoint 12's answer; `holder` is the stored `acked_by`, absent for `resolved` (Q4).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct PhoneAckAnswer {
    /// `acknowledged`, `already_acknowledged`, `resolved` or `still_paging`.
    pub result: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder: Option<String>,
}

/// A 403 of endpoints 11 and 12 that is not the page route's own; the app shows `message`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
pub struct PhoneRefusal {
    pub code: &'static str,
    pub message: &'static str,
}

impl PhoneRefusal {
    /// One answer for every registration or page this phone may not name, so ids cannot be probed.
    pub const NOT_PUSHED: Self = Self {
        code: "not_pushed",
        message: "This phone was not sent that page",
    };
    pub const TEST_EXPIRED: Self = Self {
        code: "test_expired",
        message: "This test is too old. Send another one.",
    };
    pub const NOT_MEMBER: Self = Self {
        code: "not_member",
        message: "You are no longer a member of this organization",
    };
    pub const BLOCKED: Self = Self {
        code: "blocked",
        message: "Your account is blocked in this organization",
    };
    pub const NO_PERMISSION: Self = Self {
        code: "no_permission",
        message: "You do not have permission to acknowledge pages in this organization",
    };
}

/// What a test id that verified names (A4-R9).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestClaims {
    pub org_id: String,
    pub user_email: String,
    pub registration_id: String,
    /// Unix microseconds.
    pub expires_at: i64,
}

/// The session a receipt came from: its person and its install.
#[derive(Debug, Clone, Copy)]
pub struct ReceiptCaller<'a> {
    pub user_email: &'a str,
    pub install_id: &'a str,
}

/// What endpoint 11 has read before it decides.
#[derive(Debug, Clone, Copy)]
pub struct ReceiptFacts<'a> {
    pub device: Option<&'a PushDevice>,
    /// The page's delivery rows; empty for a test.
    pub deliveries: &'a [ResponseEvent],
    /// The page's `DeviceReceipt` entries; empty for a test.
    pub receipts: &'a [ResponseEvent],
    /// The test id's claims when it verified; `None` for a page or a test id that did not.
    pub test: Option<&'a TestClaims>,
}

/// What endpoint 11 does with one receipt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReceiptDecision {
    /// Write this `DeviceReceipt` entry on the page.
    Write(Box<ResponseEvent>),
    /// Mark the registration verified.
    Verify,
    /// Answer 204 and store nothing.
    Nothing,
    /// 403 `not_pushed`: no such registration of this session, or no push of this to it.
    NotPushed,
    /// 403 `test_expired`: the test went to this phone, over ten minutes ago.
    TestExpired,
    /// 400 `invalid_request`: `confirmed` names a page.
    Invalid,
}

/// Endpoint 12's answer for the page as read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PhoneAck {
    /// The caller holds it, as stored.
    Acknowledged(String),
    /// Someone else holds it, as stored.
    AlreadyAcknowledged(String),
    Resolved,
    /// Nobody holds it yet, so the phone's acknowledge runs.
    Unheld,
}

impl PhoneAck {
    /// The body endpoint 12 answers; `None` while nobody holds the page. [pure][no-fail]
    pub fn answer(&self) -> Option<PhoneAckAnswer> {
        let (result, holder) = match self {
            Self::Acknowledged(h) => ("acknowledged", Some(h.clone())),
            Self::AlreadyAcknowledged(h) => ("already_acknowledged", Some(h.clone())),
            Self::Resolved => ("resolved", None),
            Self::Unheld => return None,
        };
        Some(PhoneAckAnswer { result, holder })
    }

    /// The answer once the acknowledge ran; a page still unheld keeps paging. [pure][no-fail]
    pub fn answer_after_ack(&self) -> PhoneAckAnswer {
        self.answer().unwrap_or(PhoneAckAnswer {
            result: "still_paging",
            holder: None,
        })
    }
}

/// True iff push is on and a device is enabled, verified and not disabled. [pure][no-fail]
pub fn push_reachable(devices: &[PushDevice], push_on: bool) -> bool {
    push_on && devices.iter().any(device_reachable)
}

/// A member's devices at `now`, each with its sign-out (`None` = out), counted. [pure][no-fail]
pub fn push_summary(rows: &[(PushDevice, Option<i64>)], now: i64) -> PushSummary {
    rows.iter()
        .fold(PushSummary::default(), |sum, (device, out_at)| {
            let reachable = device_reachable(device);
            PushSummary {
                devices: sum.devices + 1,
                verified: sum.verified + u32::from(reachable),
                not_loud: sum.not_loud + u32::from(device_not_loud(device)),
                signed_out: sum.signed_out + u32::from(out_at.is_none()),
                stale: sum.stale + u32::from(reachable && device_stale(device, now)),
                signs_out_at: match (sum.signs_out_at, *out_at) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                },
            }
        })
}

/// The registrations a page's push rows say took it, in run `run` or in any run. [pure][no-fail]
pub fn pushed_registrations(deliveries: &[ResponseEvent], run: Option<i32>) -> BTreeSet<String> {
    deliveries
        .iter()
        .filter(|e| is_push_delivery(e) && run.is_none_or(|r| e.run() == r))
        .flat_map(|e| e.devices.iter().filter(|d| d.status == ACCEPTED))
        .map(|d| d.registration_id.clone())
        .collect()
}

/// Endpoint 11's body when it is exactly one receipt with exactly one id. [pure][no-fail]
pub fn parse_receipt_request(body: &[u8]) -> Option<Receipt> {
    let wire: ReceiptRequest = serde_json::from_slice(body).ok()?;
    let target = match (wire.response_id, wire.test_id) {
        (Some(id), None) if !id.is_empty() => ReceiptTarget::Page(id),
        (None, Some(id)) if !id.is_empty() => ReceiptTarget::Test(id),
        _ => return None,
    };
    (!wire.registration_id.is_empty()).then_some(Receipt {
        registration_id: wire.registration_id,
        target,
        event: wire.event,
        at_ms: wire.at,
    })
}

/// Endpoint 12's body when it names a registration and a page. [pure][no-fail]
pub fn parse_phone_ack_request(body: &[u8]) -> Option<PhoneAckRequest> {
    let req: PhoneAckRequest = serde_json::from_slice(body).ok()?;
    (!req.registration_id.is_empty() && !req.response_id.is_empty()).then_some(req)
}

/// A receipt's timeline line; the seconds show only within 0-600 s. [pure][no-fail]
pub fn receipt_line(
    device_name: &str,
    reached: Reached,
    at_ms: i64,
    delivered_at_us: i64,
) -> String {
    let line = match reached {
        Reached::Delivered => format!("Delivered to {device_name}"),
        Reached::Rang => format!("Rang on {device_name}"),
    };
    let after_ms = at_ms.saturating_sub(delivered_at_us / 1_000);
    if (0..=MAX_RECEIPT_LATENCY_SECS * 1_000).contains(&after_ms) {
        format!("{line}, {} s after sending", after_ms / 1_000)
    } else {
        line
    }
}

/// What endpoint 11 does with `receipt` from `caller` at `now` (µs). [pure][no-fail]
pub fn receipt_decision(
    receipt: &Receipt,
    caller: ReceiptCaller<'_>,
    facts: ReceiptFacts<'_>,
    now: i64,
) -> ReceiptDecision {
    let Some(device) = facts.device.filter(|d| {
        d.id == receipt.registration_id
            && d.install_id == caller.install_id
            && d.user_email.eq_ignore_ascii_case(caller.user_email)
    }) else {
        return ReceiptDecision::NotPushed;
    };
    match &receipt.target {
        ReceiptTarget::Page(_) => page_receipt(receipt.event, receipt.at_ms, device, facts, now),
        ReceiptTarget::Test(_) => test_receipt(receipt.event, device, facts.test, now),
    }
}

/// Endpoint 12's answer from the page as read, for `caller` (A4-R12). [pure][no-fail]
pub fn ack_answer(record: &Response, caller: &str) -> PhoneAck {
    if record.closed_at.is_some() || record.state.is_terminal() {
        return PhoneAck::Resolved;
    }
    match &record.acked_by {
        Some(holder) if holder.eq_ignore_ascii_case(caller) => {
            PhoneAck::Acknowledged(holder.clone())
        }
        Some(holder) => PhoneAck::AlreadyAcknowledged(holder.clone()),
        None => PhoneAck::Unheld,
    }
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

/// A page receipt from `device`: the latest push to it, then one entry per run and event.
fn page_receipt(
    event: ReceiptEvent,
    at_ms: i64,
    device: &PushDevice,
    facts: ReceiptFacts<'_>,
    now: i64,
) -> ReceiptDecision {
    let reached = match event {
        ReceiptEvent::Confirmed => return ReceiptDecision::Invalid,
        // A4-R7: an iPhone cannot prove its own ring, so only the delivery is recorded.
        ReceiptEvent::Rang if device.platform == IOS => Reached::Delivered,
        ReceiptEvent::Rang => Reached::Rang,
        ReceiptEvent::Delivered => Reached::Delivered,
    };
    let Some(delivery) = facts
        .deliveries
        .iter()
        .filter(|e| is_push_delivery(e) && accepted_by(e, &device.id))
        .max_by_key(|e| e.at)
    else {
        return ReceiptDecision::NotPushed;
    };
    let repeat = facts.receipts.iter().any(|e| {
        e.kind == ResponseEventKind::DeviceReceipt
            && e.run() == delivery.run()
            && e.devices
                .iter()
                .any(|d| d.registration_id == device.id && d.status == reached.as_str())
    });
    if repeat {
        return ReceiptDecision::Nothing;
    }
    let body = receipt_line(&device.device_name, reached, at_ms, delivery.at);
    let mut entry = ResponseEvent::new(
        ResponseEventKind::DeviceReceipt,
        now,
        device.user_email.clone(),
        body,
    );
    entry.ladder_run = delivery.ladder_run;
    entry.recipient = Some(device.user_email.clone());
    entry.channel = Some(Channel::Push);
    entry.devices = vec![PushedDevice {
        registration_id: device.id.clone(),
        device_name: device.device_name.clone(),
        status: reached.as_str().to_string(),
        sent_at: Some(delivery.at),
    }];
    ReceiptDecision::Write(Box::new(entry))
}

/// A test receipt from `device`: only its own test id counts, in time, and only `confirmed` acts.
fn test_receipt(
    event: ReceiptEvent,
    device: &PushDevice,
    claims: Option<&TestClaims>,
    now: i64,
) -> ReceiptDecision {
    let own = claims.filter(|c| {
        c.registration_id == device.id
            && c.org_id == device.org_id
            && c.user_email.eq_ignore_ascii_case(&device.user_email)
    });
    match (own, event) {
        (None, _) => ReceiptDecision::NotPushed,
        (Some(c), _) if now >= c.expires_at => ReceiptDecision::TestExpired,
        (Some(_), ReceiptEvent::Confirmed) => ReceiptDecision::Verify,
        (Some(_), ReceiptEvent::Delivered | ReceiptEvent::Rang) => ReceiptDecision::Nothing,
    }
}

fn is_push_delivery(e: &ResponseEvent) -> bool {
    e.kind == ResponseEventKind::Delivery && e.channel == Some(Channel::Push)
}

fn accepted_by(e: &ResponseEvent, registration_id: &str) -> bool {
    e.devices
        .iter()
        .any(|d| d.registration_id == registration_id && d.status == ACCEPTED)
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
            sent_at: None,
        }
    }

    /// A phone's report about the push sent at `sent_at`.
    fn reported(registration_id: &str, status: &str, sent_at: i64) -> PushedDevice {
        PushedDevice {
            sent_at: Some(sent_at),
            ..pushed(registration_id, status)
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

    /// A6-R3, A8-R2: counts per device, stale ones included, and the earliest sign-out.
    #[test]
    fn test_push_summary_table() {
        type Rows = Vec<(PushDevice, Option<i64>)>;

        let day = 24 * 60 * 60 * 1_000_000;
        let now = 100 * day;
        let quiet = PushDevice {
            ring_through: 3,
            ..device()
        };
        let unverified = PushDevice {
            verified_at: None,
            ..device()
        };
        let seen = |days_ago: i64, d: PushDevice| PushDevice {
            last_seen_at: Some(now - days_ago * day),
            ..d
        };
        let summary = |devices, verified, not_loud, signed_out, stale, signs_out_at| PushSummary {
            devices,
            verified,
            not_loud,
            signed_out,
            stale,
            signs_out_at,
        };
        let cases: &[(&str, Rows, PushSummary)] = &[
            ("no devices", vec![], summary(0, 0, 0, 0, 0, None)),
            (
                "one verified loud",
                vec![(device(), Some(50))],
                summary(1, 1, 0, 0, 0, Some(50)),
            ),
            (
                "one not loud",
                vec![(quiet, Some(50))],
                summary(1, 1, 1, 0, 0, Some(50)),
            ),
            (
                "one signed out",
                vec![(device(), None)],
                summary(1, 1, 0, 1, 0, None),
            ),
            (
                "earliest of two times",
                vec![
                    (device(), Some(90)),
                    (unverified.clone(), Some(40)),
                    (device(), None),
                ],
                summary(3, 2, 0, 1, 0, Some(40)),
            ),
            (
                "stale only when reachable and not seen for over 30 days",
                vec![
                    (seen(31, device()), Some(50)),
                    (seen(30, device()), Some(50)),
                    (seen(31, unverified), Some(50)),
                    (device(), Some(50)),
                ],
                summary(4, 3, 0, 0, 1, Some(50)),
            ),
        ];
        for (name, rows, want) in cases {
            assert_eq!(push_summary(rows, now), *want, "{name}");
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

    fn delivery(
        run: Option<i32>,
        at: i64,
        channel: Channel,
        devices: &[(&str, &str)],
    ) -> ResponseEvent {
        let mut e = ResponseEvent::new(ResponseEventKind::Delivery, at, "o2-engine", "")
            .delivered_to("ana@o2.ai", channel, true);
        e.ladder_run = run;
        e.devices = devices
            .iter()
            .map(|(id, status)| pushed(id, status))
            .collect();
        e
    }

    /// Ana's Android phone `d_1`, pushed `resp_1` in run 1 at 10 s and in run 2 at 100 s.
    fn ledger() -> Vec<ResponseEvent> {
        vec![
            delivery(
                None,
                10_000_000,
                Channel::Push,
                &[("d_1", "accepted"), ("d_2", "not_sent")],
            ),
            delivery(None, 10_000_000, Channel::Email, &[]),
            delivery(
                Some(2),
                100_000_000,
                Channel::Push,
                &[("d_1", "accepted"), ("d_3", "accepted")],
            ),
        ]
    }

    fn android() -> PushDevice {
        PushDevice {
            platform: 2,
            ..device()
        }
    }

    fn receipt(target: ReceiptTarget, event: ReceiptEvent, at_ms: i64) -> Receipt {
        Receipt {
            registration_id: "d_1".into(),
            target,
            event,
            at_ms,
        }
    }

    fn page_receipt(event: ReceiptEvent, at_ms: i64) -> Receipt {
        receipt(ReceiptTarget::Page("resp_1".into()), event, at_ms)
    }

    const ANA: ReceiptCaller<'static> = ReceiptCaller {
        user_email: "Ana@o2.ai",
        install_id: "i_1",
    };

    fn decide(
        r: &Receipt,
        device: &PushDevice,
        receipts: &[ResponseEvent],
        now: i64,
    ) -> ReceiptDecision {
        let ledger = ledger();
        let facts = ReceiptFacts {
            device: Some(device),
            deliveries: &ledger,
            receipts,
            test: None,
        };
        receipt_decision(r, ANA, facts, now)
    }

    fn written(decision: ReceiptDecision) -> ResponseEvent {
        match decision {
            ReceiptDecision::Write(event) => *event,
            other => panic!("no entry: {other:?}"),
        }
    }

    /// A4-R1, A4-R5: accepted devices only, from one run or from any.
    #[test]
    fn test_pushed_registrations_are_the_accepted_push_devices_of_a_run() {
        let ledger = ledger();
        let set = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<BTreeSet<_>>();
        assert_eq!(pushed_registrations(&ledger, Some(1)), set(&["d_1"]));
        assert_eq!(pushed_registrations(&ledger, Some(2)), set(&["d_1", "d_3"]));
        assert_eq!(pushed_registrations(&ledger, Some(3)), set(&[]));
        assert_eq!(pushed_registrations(&ledger, None), set(&["d_1", "d_3"]));
        let page_entry = ResponseEvent {
            kind: ResponseEventKind::Page,
            ..delivery(None, 1, Channel::Push, &[("d_9", "accepted")])
        };
        assert_eq!(pushed_registrations(&[page_entry], None), set(&[]));
    }

    /// A4-R4: endpoint 11's body is decoded strictly, with exactly one of the two ids.
    #[test]
    fn test_parse_receipt_request_table() {
        let page = page_receipt(ReceiptEvent::Rang, 7);
        let test = receipt(
            ReceiptTarget::Test("t.1".into()),
            ReceiptEvent::Confirmed,
            7,
        );
        let cases: [(&str, Option<Receipt>); 9] = [
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","event":"rang","at":7}"#,
                Some(page),
            ),
            (
                r#"{"registration_id":"d_1","test_id":"t.1","event":"confirmed","at":7}"#,
                Some(test),
            ),
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","test_id":"t.1","event":"rang","at":7}"#,
                None,
            ),
            (r#"{"registration_id":"d_1","event":"rang","at":7}"#, None),
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","event":"rang","at":7,"x":1}"#,
                None,
            ),
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","event":"read","at":7}"#,
                None,
            ),
            (
                r#"{"registration_id":"","response_id":"resp_1","event":"rang","at":7}"#,
                None,
            ),
            (
                r#"{"registration_id":"d_1","response_id":"","event":"rang","at":7}"#,
                None,
            ),
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","event":"rang","at":"7"}"#,
                None,
            ),
        ];
        for (body, want) in cases {
            assert_eq!(parse_receipt_request(body.as_bytes()), want, "{body}");
        }
    }

    /// A4-R4: endpoint 12's body names a registration and a page, and nothing else.
    #[test]
    fn test_parse_phone_ack_request_table() {
        let want = PhoneAckRequest {
            registration_id: "d_1".into(),
            response_id: "resp_1".into(),
        };
        let cases: [(&str, Option<PhoneAckRequest>); 4] = [
            (
                r#"{"registration_id":"d_1","response_id":"resp_1"}"#,
                Some(want),
            ),
            (
                r#"{"registration_id":"d_1","response_id":"resp_1","take_over":true}"#,
                None,
            ),
            (r#"{"registration_id":"d_1"}"#, None),
            (r#"{"registration_id":"d_1","response_id":""}"#, None),
        ];
        for (body, want) in cases {
            assert_eq!(parse_phone_ack_request(body.as_bytes()), want, "{body}");
        }
    }

    /// A4-R6, Q6: the seconds after the delivery show only within 0-600 s.
    #[test]
    fn test_receipt_line_table() {
        let sent = 1_000_000_000;
        let cases = [
            (
                Reached::Rang,
                1_012_400,
                "Rang on Pixel 8, 12 s after sending",
            ),
            (
                Reached::Delivered,
                1_000_000,
                "Delivered to Pixel 8, 0 s after sending",
            ),
            (
                Reached::Rang,
                1_600_000,
                "Rang on Pixel 8, 600 s after sending",
            ),
            (Reached::Rang, 1_600_001, "Rang on Pixel 8"),
            (
                Reached::Delivered,
                1_000_000 + 20 * 60_000,
                "Delivered to Pixel 8",
            ),
            (Reached::Rang, 999_999, "Rang on Pixel 8"),
        ];
        for (reached, at_ms, want) in cases {
            assert_eq!(
                receipt_line("Pixel 8", reached, at_ms, sent),
                want,
                "{at_ms}"
            );
        }
    }

    /// A4-R6: a receipt is one entry in the delivery's run, from and to the owner, on Push.
    #[test]
    fn test_a_page_receipt_writes_one_entry_for_its_delivery() {
        let event = written(decide(
            &page_receipt(ReceiptEvent::Delivered, 103_000),
            &android(),
            &[],
            77,
        ));
        let want = ResponseEvent {
            ladder_run: Some(2),
            recipient: Some("ana@o2.ai".into()),
            channel: Some(Channel::Push),
            devices: vec![reported("d_1", "delivered", 100_000_000)],
            ..ResponseEvent::new(
                ResponseEventKind::DeviceReceipt,
                77,
                "ana@o2.ai",
                "Delivered to Pixel 8, 3 s after sending",
            )
        };
        assert_eq!(event, want);
        let rang = written(decide(
            &page_receipt(ReceiptEvent::Rang, 105_000),
            &android(),
            &[],
            78,
        ));
        assert_eq!(rang.devices, vec![reported("d_1", "rang", 100_000_000)]);
        assert_eq!(rang.body, "Rang on Pixel 8, 5 s after sending");
    }

    /// A4-R6: the same receipt for the same run twice writes once; another event still writes.
    #[test]
    fn test_a_repeated_receipt_writes_nothing() {
        let first = written(decide(
            &page_receipt(ReceiptEvent::Rang, 105_000),
            &android(),
            &[],
            77,
        ));
        let again = decide(
            &page_receipt(ReceiptEvent::Rang, 100_009),
            &android(),
            std::slice::from_ref(&first),
            78,
        );
        assert_eq!(again, ReceiptDecision::Nothing);
        let delivered = decide(
            &page_receipt(ReceiptEvent::Delivered, 100_009),
            &android(),
            std::slice::from_ref(&first),
            78,
        );
        assert!(
            matches!(delivered, ReceiptDecision::Write(_)),
            "{delivered:?}"
        );
        let earlier_run = ResponseEvent {
            ladder_run: None,
            ..first
        };
        let other_run = decide(
            &page_receipt(ReceiptEvent::Rang, 100_009),
            &android(),
            &[earlier_run],
            78,
        );
        assert!(
            matches!(other_run, ReceiptDecision::Write(_)),
            "{other_run:?}"
        );
    }

    /// A4-R7: a ring from an iPhone is not proven, so it is stored as a delivery.
    #[test]
    fn test_an_ios_ring_is_stored_as_delivered() {
        let event = written(decide(
            &page_receipt(ReceiptEvent::Rang, 105_000),
            &device(),
            &[],
            77,
        ));
        assert_eq!(
            event.devices,
            vec![reported("d_1", "delivered", 100_000_000)]
        );
        assert_eq!(event.body, "Delivered to Pixel 8, 5 s after sending");
    }

    /// A4-R4, A4-R5, A4-R6: who may report which push, and `confirmed` on a page.
    #[test]
    fn test_receipt_refusals() {
        let rang = page_receipt(ReceiptEvent::Rang, 105_000);
        let other_install = PushDevice {
            install_id: "i_2".into(),
            ..android()
        };
        let other_person = PushDevice {
            user_email: "bo@o2.ai".into(),
            ..android()
        };
        let not_sent = PushDevice {
            id: "d_2".into(),
            ..android()
        };
        let never = receipt(ReceiptTarget::Page("resp_9".into()), ReceiptEvent::Rang, 1);
        let ledger = ledger();
        let only_resp_9 = |r: &Receipt| match &r.target {
            ReceiptTarget::Page(id) if id == "resp_9" => &[][..],
            _ => &ledger[..],
        };
        let cases: [(&str, &Receipt, Option<&PushDevice>, ReceiptDecision); 6] = [
            (
                "no such registration",
                &rang,
                None,
                ReceiptDecision::NotPushed,
            ),
            (
                "another install",
                &rang,
                Some(&other_install),
                ReceiptDecision::NotPushed,
            ),
            (
                "another person",
                &rang,
                Some(&other_person),
                ReceiptDecision::NotPushed,
            ),
            (
                "not accepted",
                &Receipt {
                    registration_id: "d_2".into(),
                    ..rang.clone()
                },
                Some(&not_sent),
                ReceiptDecision::NotPushed,
            ),
            (
                "never pushed",
                &never,
                Some(&android()),
                ReceiptDecision::NotPushed,
            ),
            (
                "confirmed on a page",
                &page_receipt(ReceiptEvent::Confirmed, 1),
                Some(&android()),
                ReceiptDecision::Invalid,
            ),
        ];
        for (why, r, device, want) in cases {
            let facts = ReceiptFacts {
                device,
                deliveries: only_resp_9(r),
                receipts: &[],
                test: None,
            };
            assert_eq!(receipt_decision(r, ANA, facts, 1), want, "{why}");
        }
    }

    /// A4-R9, O5: this registration's test id verifies on `confirmed`, and says when it is too old.
    #[test]
    fn test_test_receipt_table() {
        let claims = TestClaims {
            org_id: "acme".into(),
            user_email: "ana@o2.ai".into(),
            registration_id: "d_1".into(),
            expires_at: 600_000_000,
        };
        let other_reg = TestClaims {
            registration_id: "d_2".into(),
            ..claims.clone()
        };
        let other_org = TestClaims {
            org_id: "beta".into(),
            ..claims.clone()
        };
        let test = |event| receipt(ReceiptTarget::Test("t.1".into()), event, 1);
        let cases: [(
            &str,
            ReceiptEvent,
            Option<&TestClaims>,
            i64,
            ReceiptDecision,
        ); 9] = [
            (
                "confirmed in time",
                ReceiptEvent::Confirmed,
                Some(&claims),
                599_999_999,
                ReceiptDecision::Verify,
            ),
            (
                "confirmed after 10 min",
                ReceiptEvent::Confirmed,
                Some(&claims),
                600_000_000,
                ReceiptDecision::TestExpired,
            ),
            (
                "delivered after 10 min",
                ReceiptEvent::Delivered,
                Some(&claims),
                600_000_000,
                ReceiptDecision::TestExpired,
            ),
            (
                "another registration's id after 10 min",
                ReceiptEvent::Confirmed,
                Some(&other_reg),
                600_000_000,
                ReceiptDecision::NotPushed,
            ),
            (
                "another registration's id",
                ReceiptEvent::Confirmed,
                Some(&other_reg),
                1,
                ReceiptDecision::NotPushed,
            ),
            (
                "another org's id",
                ReceiptEvent::Confirmed,
                Some(&other_org),
                1,
                ReceiptDecision::NotPushed,
            ),
            (
                "an id that did not verify",
                ReceiptEvent::Confirmed,
                None,
                1,
                ReceiptDecision::NotPushed,
            ),
            (
                "delivered",
                ReceiptEvent::Delivered,
                Some(&claims),
                1,
                ReceiptDecision::Nothing,
            ),
            (
                "rang",
                ReceiptEvent::Rang,
                Some(&claims),
                1,
                ReceiptDecision::Nothing,
            ),
        ];
        let d = android();
        for (why, event, claims, now, want) in cases {
            let facts = ReceiptFacts {
                device: Some(&d),
                deliveries: &[],
                receipts: &[],
                test: claims,
            };
            assert_eq!(
                receipt_decision(&test(event), ANA, facts, now),
                want,
                "{why}"
            );
        }
    }

    /// A4-R12, Q4: the answer from the record as read, for the caller.
    #[test]
    fn test_ack_answer_table() {
        use super::super::{
            response::{ResponderRole, ResponseState},
            subject::{SubjectRef, SubjectType},
        };

        let record = |acked_by: Option<&str>, closed_at: Option<i64>| Response {
            id: "resp_1".into(),
            org_id: "acme".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_1", 1),
            team_id: None,
            title: None,
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: None,
            priority: 1,
            responder_role: ResponderRole::Owner,
            origin_response_id: None,
            requested_by: None,
            state: ResponseState::Triggered,
            opened_at: 1,
            acked_by: acked_by.map(str::to_string),
            acked_at: None,
            closed_at,
            incident_id: None,
            exhausted_at: None,
            updated_at: 1,
        };
        let cases = [
            ("unheld", record(None, None), PhoneAck::Unheld),
            (
                "held by the caller",
                record(Some("ana@o2.ai"), None),
                PhoneAck::Acknowledged("ana@o2.ai".into()),
            ),
            (
                "held by another",
                record(Some("bo@o2.ai"), None),
                PhoneAck::AlreadyAcknowledged("bo@o2.ai".into()),
            ),
            (
                "closed",
                record(Some("bo@o2.ai"), Some(5)),
                PhoneAck::Resolved,
            ),
        ];
        for (why, r, want) in cases {
            assert_eq!(ack_answer(&r, "Ana@o2.ai"), want, "{why}");
        }
        let wire = |a: PhoneAck| serde_json::to_value(a.answer()).unwrap();
        assert_eq!(
            wire(PhoneAck::AlreadyAcknowledged("bo@o2.ai".into())),
            serde_json::json!({"result": "already_acknowledged", "holder": "bo@o2.ai"})
        );
        assert_eq!(
            wire(PhoneAck::Resolved),
            serde_json::json!({"result": "resolved"})
        );
        assert_eq!(PhoneAck::Unheld.answer(), None);
        assert_eq!(
            serde_json::to_value(PhoneAck::Unheld.answer_after_ack()).unwrap(),
            serde_json::json!({"result": "still_paging"})
        );
    }

    #[tokio::test]
    async fn test_a_record_outside_a_scope_is_dropped_without_panicking() {
        record_device(pushed("d_1", "accepted"));
        let ((), devices) = collect_devices(async {}).await;
        assert!(devices.is_empty());
    }
}
