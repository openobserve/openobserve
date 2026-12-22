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

//! Test-send: post a REAL message to a REAL destination, marked `[TEST] `.
//!
//! This is the only notifications feature that reaches a live channel — a
//! Slack webhook, a PagerDuty service, an inbox. Two things follow:
//!
//! 1. Every rendered title is prefixed `[TEST] ` ([`build_test_message`]), so a test can never be
//!    mistaken for a real page.
//! 2. Sending is rate-capped per user ([`check_rate_limit`]) — a runaway UI loop or a scripted
//!    abuse case must not be able to spam someone's real channel.
//!
//! [`build_test_message`] is split from [`test_send`] specifically so the
//! `[TEST] ` marking can be asserted on the `RenderedMessage` without any
//! network I/O (brief Step 1).

use std::{
    collections::HashMap,
    sync::{LazyLock, RwLock},
    time::{SystemTime, UNIX_EPOCH},
};

use config::{
    get_config,
    meta::{
        alerts::{
            content_spec::ContentSpec,
            level::AlertLevel,
            notification_kind::{NotificationKind, PlatformAction},
        },
        destinations::DestinationType,
        secret_refs::mentions_secrets,
        servicenow::{PASSWORD_KEY, SignIn},
    },
};
use infra::redact::Redactor;

use super::{
    context::NotificationContext,
    format::derive_channel_format,
    platform::platform_of,
    preview::synthetic_context,
    render::render,
    resolve::resolve_content,
    secret_headers::{self, SecretRefused},
    send::SendError,
};
use crate::alerts::alert::dispatch_test_message;
pub use crate::alerts::notifications::render::RenderedMessage;

/// Marker prepended to every test-send title/subject. Never remove or make
/// conditional — it is the entire reason a test-send is safe to build.
pub const TEST_MARKER: &str = config::meta::slack::TEST_MARKER;

/// Per-user fixed 60s window, kept in this node's memory: `(window_start_unix_secs, count)`.
static RATE_LIMITER: LazyLock<RwLock<HashMap<String, (i64, u32)>>> =
    LazyLock::new(|| RwLock::new(HashMap::new()));

/// Longest receiver body a test-send error shows.
const MAX_ERROR_BODY_CHARS: usize = 200;

#[derive(Debug)]
pub enum TestSendError {
    /// Per-user rate cap exceeded — mapped to HTTP 429 by the handler.
    RateLimited {
        retry_after_secs: i64,
    },
    RenderFailed(String),
    DispatchFailed(String),
    /// Draft fails the same content validation `templates::save` applies.
    InvalidContent(String),
    /// A live send of this kind skips the destination's platform, so the test does not send.
    PlatformSkipped(NotificationKind),
    /// A header ref the caller may not send, or one the store could not read.
    SecretRef(SecretRefused),
}

impl std::fmt::Display for TestSendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::RateLimited { retry_after_secs } => write!(
                f,
                "Too many test-sends — try again in {retry_after_secs}s (limit: {}/min)",
                get_config().limit.alert_test_send_per_minute
            ),
            Self::RenderFailed(e) => write!(f, "test-send render failed: {e}"),
            Self::DispatchFailed(e) => write!(f, "test-send dispatch failed: {e}"),
            Self::InvalidContent(e) => write!(f, "{e}"),
            Self::PlatformSkipped(kind) => write!(
                f,
                "Not sent: a live {kind} notification skips this destination's platform"
            ),
            Self::SecretRef(refused) => write!(f, "{refused}"),
        }
    }
}

impl std::error::Error for TestSendError {}

/// Check and record one test-send attempt for `user_id` against the
/// configured per-minute cap. Returns `Err(RateLimited)` without recording
/// the attempt when already at the cap — a rejected call must not itself
/// count against the next window.
pub fn check_rate_limit(user_id: &str) -> Result<(), TestSendError> {
    let limit = get_config().limit.alert_test_send_per_minute;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    check_rate_limit_at(user_id, limit, now)
}

/// [`check_rate_limit`] with the limit and current time as parameters —
/// split out so the `limit == 0` ("unlimited") branch and the sliding-window
/// arithmetic can be unit-tested deterministically without racing
/// `config::CONFIG` (a process-global `ArcSwap` shared with every other test
/// in this crate) or sleeping in a test.
fn check_rate_limit_at(user_id: &str, limit: u32, now: i64) -> Result<(), TestSendError> {
    if limit == 0 {
        // 0 = unlimited, consistent with the codebase's other `0 = unlimited`
        // knobs (e.g. `alert_max_group_notifications_per_eval`). Returns
        // immediately — no user/window bookkeeping happens below this line,
        // so an unlimited config never touches the rate-limiter map at all.
        return Ok(());
    }

    let mut map = RATE_LIMITER.write().unwrap_or_else(|e| e.into_inner());

    // Opportunistic pruning: every write drops entries whose window has
    // already elapsed. Without this the map is unbounded — one permanent
    // entry per distinct user id ever seen, i.e. a slow leak on a request
    // path. This keeps the map bounded to users active in the last 60s at
    // negligible per-call cost (a single pass over what is, in practice, a
    // small map).
    map.retain(|_, v| now - v.0 < 60);

    let entry = map.entry(user_id.to_string()).or_insert((now, 0));

    // New 60s window: reset.
    if now - entry.0 >= 60 {
        *entry = (now, 0);
    }

    if entry.1 >= limit {
        let retry_after_secs = 60 - (now - entry.0);
        return Err(TestSendError::RateLimited { retry_after_secs });
    }

    entry.1 += 1;
    Ok(())
}

/// Build the `[TEST] `-marked rendered message for a destination + content
/// spec, WITHOUT dispatching it. Pure and side-effect-free — reuses the exact
/// `synthetic_context` / `resolve_content` / `render` path the live preview
/// (Task 12/13) and send path (Task 9) share, so a test-send previews
/// identically to what a real alert would produce for the same spec.
///
/// The marker is stamped onto `content.title` BEFORE rendering, not by
/// post-processing the rendered payload: every renderer's output shape
/// differs (Slack is a Block Kit array with no top-level `title`/`text` key,
/// Teams is a card object, the webhook envelope has a `title` key, and
/// email's subject IS the title), and every renderer already reads
/// `content.title` verbatim — so mutating it once here guarantees the marker
/// lands correctly in whichever format the destination resolves to, current
/// or future, without the marker logic needing to know each payload shape.
pub fn build_test_message(
    dest_type: &DestinationType,
    spec: &ContentSpec,
) -> Result<RenderedMessage, TestSendError> {
    Ok(build_test_message_with_title(dest_type, spec, NotificationKind::Alert)?.1)
}

/// Same as [`build_test_message`], but also returns the marked title used to
/// render it — needed by [`test_send`] as the SNS dispatch subject (the SNS
/// transport takes a subject as a separate argument rather than reading it
/// out of the rendered payload; see `dispatch_test_message`, alert.rs).
fn build_test_message_with_title(
    dest_type: &DestinationType,
    spec: &ContentSpec,
    kind: NotificationKind,
) -> Result<(String, RenderedMessage), TestSendError> {
    // Hold the draft to the same bar `templates::save` applies, so a
    // test-send cannot "succeed" on a template that cannot be saved.
    spec.validate().map_err(TestSendError::InvalidContent)?;

    let format = derive_channel_format(dest_type);
    let ctx = test_context(kind);
    // The live path (`notify::route`) skips this platform for this event, so a test must not send.
    if platform_of(dest_type).is_some() && kind.platform_action(ctx.event) == PlatformAction::Skip {
        return Err(TestSendError::PlatformSkipped(kind));
    }
    let mut content = resolve_content(spec, &ctx, format.channel_family());
    content.title = format!("{TEST_MARKER}{}", content.title);
    let title = content.title.clone();

    let rendered =
        render(format, &content, &ctx).map_err(|e| TestSendError::RenderFailed(e.to_string()))?;

    Ok((title, rendered))
}

/// The sample a test-send renders: the alert fixture, or the kind's own example.
fn test_context(kind: NotificationKind) -> NotificationContext {
    match kind {
        NotificationKind::Alert => synthetic_context(Some(AlertLevel::Critical)),
        kind => super::examples::example_context(kind, false),
    }
}

/// Sends the `[TEST] `-marked message to the saved destination `dest_name`; tests call
/// [`build_test_message`] to skip the network. Charges the rate limit only once checks pass.
pub async fn test_send(
    org_id: &str,
    user_id: &str,
    dest_name: &str,
    dest_type: &DestinationType,
    spec: &ContentSpec,
    kind: NotificationKind,
) -> Result<String, TestSendError> {
    if let DestinationType::SlackApp(target) = dest_type {
        spec.validate().map_err(TestSendError::InvalidContent)?;
        let ctx = test_context(kind);
        let content = resolve_content(spec, &ctx, "slack");
        let wire = crate::alerts::slack_publish::wire_from_content(&content, &ctx);
        check_rate_limit(user_id)?;
        return crate::alerts::slack_publish::send_test_wire(org_id, target, wire)
            .await
            .map_err(|e| TestSendError::DispatchFailed(e.to_string()));
    }
    let (title, rendered) = build_test_message_with_title(dest_type, spec, kind)?;
    // A test renders a sample, never the destination's metadata, so its refs are not fetched.
    let dest_type = &without_metadata_refs(dest_type);
    email_reaches_a_member(org_id, dest_type)
        .await
        .map_err(|e| TestSendError::DispatchFailed(dispatch_error_text(&e, None)))?;
    secret_headers::check_unsent(org_id, user_id, dest_name, dest_type)
        .await
        .map_err(TestSendError::SecretRef)?;
    check_rate_limit(user_id)?;
    let resolved = secret_headers::resolve_send_type(org_id, dest_name, dest_type)
        .await
        .map_err(TestSendError::SecretRef)?;
    let (dest_type, values) = match resolved {
        Some((with_values, values)) => (with_values, Some(std::sync::Arc::new(values))),
        None => (dest_type.clone(), None),
    };
    let sent = dispatch_test_message(org_id, &dest_type, &title, rendered);
    let sent = match &values {
        Some(values) => secret_headers::scoped(values, sent).await,
        None => sent.await,
    };
    let redactor = values.as_deref().map(secret_headers::Sent::redactor);
    sent.map(|sent| redactor.map_or(sent.clone(), |r| r.redact(&sent)))
        .map_err(|e| TestSendError::DispatchFailed(dispatch_error_text(&e, redactor)))
}

/// A form test's body: `template` rendered here on the sample alert with the metadata of
/// `resolved`, so a ref the form holds in `unresolved` is filled by the store, never sent as text.
pub fn render_form_body(
    template: &str,
    unresolved: &DestinationType,
    resolved: &DestinationType,
) -> String {
    let mut ctx = test_context(NotificationKind::Alert);
    if let DestinationType::Http(endpoint) = resolved {
        ctx.metadata = endpoint
            .metadata
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        ctx.metadata.sort();
        ctx.secret_metadata = secret_headers::secret_metadata_keys(unresolved);
    }
    super::custom::apply_custom_template(template, &ctx, false)
}

/// `dest_type` without the metadata values that hold a `{{secrets.NAME}}` ref no request needs.
fn without_metadata_refs(dest_type: &DestinationType) -> DestinationType {
    let mut kept = dest_type.clone();
    if let DestinationType::Http(endpoint) = &mut kept {
        // The ServiceNow password is the request's credential, never text in the message.
        let basic = SignIn::of(endpoint) == Ok(Some(SignIn::Basic));
        let signs_in = |key: &str| basic && key == PASSWORD_KEY;
        endpoint
            .metadata
            .retain(|k, v| signs_in(k) || !mentions_secrets(v));
    }
    kept
}

/// Fails when an email destination has no org-member recipient left, so a test that would
/// send nothing is refused before it is charged.
pub(crate) async fn email_reaches_a_member(
    org_id: &str,
    dest_type: &DestinationType,
) -> Result<(), anyhow::Error> {
    if let DestinationType::Email(email) = dest_type {
        super::send::org_member_email(org_id, email).await?;
    }
    Ok(())
}

/// The dispatch error with the receiver's body cut short, and an HTML page left out; values
/// `redactor` covers are hidden before the cut, so no part of one survives it.
fn dispatch_error_text(e: &anyhow::Error, redactor: Option<&Redactor>) -> String {
    let hide = |text: String| redactor.map_or(text.clone(), |r| r.redact(&text));
    let Some(SendError::Rejected {
        status,
        body: Some(body),
    }) = e.downcast_ref::<SendError>()
    else {
        return hide(e.to_string());
    };
    let body = hide(body.trim().to_string());
    let body = body.as_str();
    if body.starts_with('<') {
        return format!("sent error status: {status} (the receiver returned an HTML page)");
    }
    if body.chars().count() <= MAX_ERROR_BODY_CHARS {
        return format!("sent error status: {status}, err: {body}");
    }
    let cut: String = body.chars().take(MAX_ERROR_BODY_CHARS).collect();
    format!("sent error status: {status}, err: {cut}…")
}

#[cfg(test)]
mod tests {
    use config::meta::destinations::Endpoint;

    use super::*;

    /// Serializes the rate-limiter tests against each other.
    ///
    /// They share the process-global [`RATE_LIMITER`], and every call prunes
    /// it with `retain(|_, v| now - v.0 < 60)` using the CALLER's `now`. So a
    /// test that steps its clock forward evicts a concurrently-running test's
    /// still-live entry. Distinct per-test user keys do NOT help — the prune
    /// is global, not per-key. Without this lock these tests fail
    /// intermittently depending purely on thread scheduling.
    static RATE_LIMIT_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// Take [`RATE_LIMIT_TEST_LOCK`], surviving a panic in another test
    /// (a poisoned mutex would otherwise cascade one failure into all of them).
    fn rate_limit_guard() -> std::sync::MutexGuard<'static, ()> {
        RATE_LIMIT_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn slack_dest() -> DestinationType {
        DestinationType::Http(Endpoint {
            url: "https://hooks.slack.com/services/x".into(),
            destination_type: Some("slack".into()),
            ..Default::default()
        })
    }

    fn sample_spec() -> ContentSpec {
        ContentSpec {
            title: "{alert_name} fired".into(),
            body: "**{alert_name}** exceeded threshold at {alert_agg_value}".into(),
            ..Default::default()
        }
    }

    /// A draft whose link scheme `save` would reject must be rejected here
    /// too, or a test-send "succeeds" on a template that cannot be saved.
    #[test]
    fn test_send_rejects_a_draft_the_save_path_would_reject() {
        let mut spec = sample_spec();
        spec.links
            .push(config::meta::alerts::content_spec::ContentLink {
                label: "click".into(),
                url: "javascript:alert(1)".into(),
                show_when: None,
            });
        let err = build_test_message(&slack_dest(), &spec)
            .expect_err("hostile link built a test message cleanly");
        assert!(
            err.to_string().contains("click"),
            "error should name the offending link, got: {err}"
        );
    }

    #[test]
    fn test_send_title_is_test_marked() {
        let rendered = build_test_message(&slack_dest(), &sample_spec()).unwrap();
        let RenderedMessage::Http { body } = rendered else {
            panic!("expected Http rendered message for a Slack destination");
        };
        let value = crate::alerts::notifications::render::slack::flat_blocks(
            &serde_json::from_str(&body).unwrap(),
        );
        // The title block is a mrkdwn link `*<url|label>*`, so the marker leads the label.
        let title = value
            .get("blocks")
            .and_then(|b| b.get(0))
            .and_then(|b| b.get("text"))
            .and_then(|t| t.get("text"))
            .and_then(|v| v.as_str())
            .expect("slack payload carries a title block with text.text");
        let label = title.split_once('|').map(|(_, rest)| rest).unwrap_or(title);
        assert!(
            label.starts_with(TEST_MARKER),
            "test-send title label must start with `[TEST] `, got: {title}"
        );
    }

    #[test]
    fn a_test_send_of_o2_default_reads_the_sample_alert_without_its_dot_above_the_bar() {
        let spec = crate::alerts::notifications::default_template::compiled_default_content();
        let RenderedMessage::Http { body } = build_test_message(&slack_dest(), &spec).unwrap()
        else {
            panic!("expected Http rendered message for a Slack destination");
        };
        let value = crate::alerts::notifications::render::slack::flat_blocks(
            &serde_json::from_str(&body).unwrap(),
        );
        let title = value["blocks"][0]["text"]["text"].as_str().unwrap();
        assert!(
            title.ends_with("|[TEST] Sample CPU alert firing>*"),
            "{title}"
        );
        let fields = value["blocks"][2]["fields"].to_string();
        assert!(fields.contains("*Level*\\nCritical"), "{fields}");
        assert!(
            fields.contains("*Time*\\n2026-08-01 10:10:00 UTC"),
            "{fields}"
        );
        assert!(!body.contains("()"), "{body}");
    }

    #[test]
    fn webhook_fallback_is_also_test_marked() {
        let dest = DestinationType::Http(Endpoint {
            url: "https://example.com/webhook".into(),
            destination_type: Some("webhook".into()),
            ..Default::default()
        });
        let rendered = build_test_message(&dest, &sample_spec()).unwrap();
        let RenderedMessage::Http { body } = rendered else {
            panic!("expected Http rendered message");
        };
        let value: serde_json::Value = serde_json::from_str(&body).unwrap();
        let title = value
            .get("title")
            .and_then(|v| v.as_str())
            .expect("webhook envelope carries a title field");
        assert!(title.starts_with(TEST_MARKER));
    }

    #[test]
    fn email_subject_is_test_marked() {
        let dest = DestinationType::Email(config::meta::destinations::Email {
            recipients: vec!["test@example.com".into()],
        });
        let rendered = build_test_message(&dest, &sample_spec()).unwrap();
        let RenderedMessage::Email { subject, .. } = rendered else {
            panic!("expected Email rendered message");
        };
        assert!(subject.starts_with(TEST_MARKER));
    }

    #[test]
    fn rate_limit_allows_up_to_configured_cap_then_rejects() {
        let _guard = rate_limit_guard();
        let user = format!("rate-limit-test-user-{}", std::process::id());
        let limit = get_config().limit.alert_test_send_per_minute.max(1);
        for _ in 0..limit {
            check_rate_limit(&user).expect("within cap must succeed");
        }
        let err = check_rate_limit(&user).expect_err("exceeding cap must be rejected");
        assert!(matches!(err, TestSendError::RateLimited { .. }));
    }

    /// SNS subject: `test_send`'s dispatch subject is the marked title, not a
    /// hardcoded literal, and never drifts from `TEST_MARKER` (which includes
    /// the trailing space — a hardcoded `"[TEST]"` would silently diverge
    /// from it). This exercises the exact value `dispatch_test_message`
    /// (alert.rs) receives as its `title` argument for an SNS destination —
    /// the dispatch call itself is not unit-tested here because
    /// `send_sns_notification` performs real AWS I/O with no mock seam
    /// anywhere else in this codebase either.
    #[test]
    fn sns_dispatch_subject_is_the_marked_title_not_a_literal() {
        let dest = DestinationType::Sns(config::meta::destinations::AwsSns {
            sns_topic_arn: "arn:aws:sns:us-east-1:123456789012:topic".into(),
            aws_region: "us-east-1".into(),
        });
        let (title, rendered) =
            build_test_message_with_title(&dest, &sample_spec(), NotificationKind::Alert).unwrap();
        assert!(title.starts_with(TEST_MARKER));
        assert_eq!(title, format!("{TEST_MARKER}Sample CPU alert fired"));
        match rendered {
            RenderedMessage::Sns { subject, .. } => assert_eq!(subject, title),
            other => panic!("expected Sns, got {other:?}"),
        }
    }

    fn platform_dest(kind: &str) -> DestinationType {
        DestinationType::Http(Endpoint {
            url: "https://events.pagerduty.com/v2/enqueue".into(),
            destination_type: Some(kind.into()),
            ..Default::default()
        })
    }

    #[test]
    fn a_downtime_test_to_a_platform_is_skipped_like_a_live_send() {
        for platform in ["pagerduty", "opsgenie", "servicenow"] {
            let err = build_test_message_with_title(
                &platform_dest(platform),
                &sample_spec(),
                NotificationKind::Downtime,
            )
            .expect_err("a live downtime send skips this platform");
            assert!(matches!(
                err,
                TestSendError::PlatformSkipped(NotificationKind::Downtime)
            ));
        }
    }

    #[test]
    fn an_alert_test_to_a_platform_still_builds() {
        build_test_message_with_title(
            &platform_dest("pagerduty"),
            &sample_spec(),
            NotificationKind::Alert,
        )
        .expect("a live alert firing triggers the platform");
    }

    #[test]
    fn a_downtime_test_to_slack_still_builds() {
        build_test_message_with_title(&slack_dest(), &sample_spec(), NotificationKind::Downtime)
            .expect("only platforms are skipped");
    }

    /// Requests that fail before dispatch do not use the caller's test-send quota.
    // The guard only serializes tests; no other task here takes it, so the await cannot deadlock.
    #[allow(clippy::await_holding_lock)]
    #[tokio::test]
    async fn an_invalid_draft_or_a_platform_skip_does_not_count_against_the_limit() {
        let _guard = rate_limit_guard();
        let user = format!("rate-limit-not-charged-{}", std::process::id());
        let mut bad = sample_spec();
        bad.links
            .push(config::meta::alerts::content_spec::ContentLink {
                label: "click".into(),
                url: "javascript:alert(1)".into(),
                show_when: None,
            });
        let invalid = test_send(
            "default",
            &user,
            "slack",
            &slack_dest(),
            &bad,
            NotificationKind::Alert,
        )
        .await;
        assert!(matches!(invalid, Err(TestSendError::InvalidContent(_))));
        let skipped = test_send(
            "default",
            &user,
            "pagerduty",
            &platform_dest("pagerduty"),
            &sample_spec(),
            NotificationKind::Downtime,
        )
        .await;
        assert!(matches!(skipped, Err(TestSendError::PlatformSkipped(_))));
        assert!(
            !RATE_LIMITER.read().unwrap().contains_key(&user),
            "no attempt reached dispatch, so none is recorded"
        );
    }

    fn rejected(body: &str) -> anyhow::Error {
        SendError::Rejected {
            status: reqwest::StatusCode::METHOD_NOT_ALLOWED,
            body: Some(body.to_string()),
        }
        .into()
    }

    #[test]
    fn a_form_test_body_is_rendered_with_the_store_value_of_a_ref_routing_key() {
        let with_key = |key: &str| {
            DestinationType::Http(Endpoint {
                url: "https://events.pagerduty.com/v2/enqueue".into(),
                destination_type: Some("pagerduty".into()),
                metadata: [
                    ("routing_key".to_string(), key.to_string()),
                    ("severity".to_string(), "critical".to_string()),
                ]
                .into(),
                ..Default::default()
            })
        };
        let unresolved = with_key("{{secrets.pd_key}}");
        let resolved = with_key("pd-{alert_name}");
        let template =
            r#"{"routing_key":"{routing_key}","severity":"{severity}","summary":"{alert_name}"}"#;
        let body = render_form_body(template, &unresolved, &resolved);
        let body: serde_json::Value = serde_json::from_str(&body).expect(&body);
        assert_eq!(body["routing_key"], "pd-{alert_name}");
        assert_eq!(body["severity"], "critical");
        assert_eq!(body["summary"], "Sample CPU alert");
    }

    #[test]
    fn a_saved_servicenow_test_keeps_its_password_and_shows_the_refusal_text() {
        let secret = "{{secrets.K}}".to_string();
        let kept = |kind: &str| {
            let dest = DestinationType::Http(Endpoint {
                destination_type: Some(kind.into()),
                metadata: [
                    ("servicenow_auth".to_string(), "basic".to_string()),
                    (PASSWORD_KEY.to_string(), secret.clone()),
                    ("credential_note".to_string(), secret.clone()),
                ]
                .into(),
                ..Default::default()
            });
            let DestinationType::Http(endpoint) = without_metadata_refs(&dest) else {
                unreachable!()
            };
            let mut keys: Vec<String> = endpoint.metadata.into_keys().collect();
            keys.sort();
            keys
        };
        assert_eq!(kept("servicenow"), ["servicenow_auth", PASSWORD_KEY]);
        assert_eq!(kept("webhook"), ["servicenow_auth"]);

        let rejected = SendError::Rejected {
            status: reqwest::StatusCode::UNAUTHORIZED,
            body: None,
        };
        let refused = anyhow::Error::from(rejected).context("ServiceNow refused the API key");
        assert_eq!(
            dispatch_error_text(&refused, None),
            "ServiceNow refused the API key"
        );
    }

    #[test]
    fn a_receiver_html_page_is_left_out_of_the_error() {
        let text = dispatch_error_text(
            &rejected("<!doctype html><html><body>no</body></html>"),
            None,
        );
        assert_eq!(
            text,
            "sent error status: 405 Method Not Allowed (the receiver returned an HTML page)"
        );
    }

    #[test]
    fn a_long_receiver_body_is_cut_and_a_short_one_kept() {
        let long = "x".repeat(MAX_ERROR_BODY_CHARS + 50);
        let text = dispatch_error_text(&rejected(&long), None);
        assert!(text.ends_with('…'), "{text}");
        assert_eq!(
            text.chars().count(),
            "sent error status: 405 Method Not Allowed, err: ".len() + MAX_ERROR_BODY_CHARS + 1
        );
        assert_eq!(
            dispatch_error_text(&rejected("bad token"), None),
            "sent error status: 405 Method Not Allowed, err: bad token"
        );
        assert_eq!(
            dispatch_error_text(&anyhow::anyhow!("dns failed"), None),
            "dns failed"
        );
    }

    #[test]
    fn an_echoed_header_value_is_hidden_before_the_body_is_cut() {
        let value = "store-value-1234";
        let redactor = Redactor::for_attempt([value]);
        // The cut would split the value, so hiding after it would leave a prefix behind.
        let pad = "y".repeat(MAX_ERROR_BODY_CHARS - 4);
        let text = dispatch_error_text(&rejected(&format!("{pad}{value}")), Some(&redactor));
        assert!(!text.contains("stor"), "{text}");
        let text = dispatch_error_text(&anyhow::anyhow!("echo Bearer {value}"), Some(&redactor));
        assert_eq!(text, "echo Bearer [REDACTED]");
    }

    // The remaining rate-limit tests use `check_rate_limit_at` with an
    // explicit `now` and `limit` rather than `check_rate_limit` (which reads
    // the real `limit` from `config::CONFIG`, a process-global `ArcSwap`
    // other tests in this crate also read — mutating it here would race
    // them). Deterministic time also avoids sleeping in a unit test to prove
    // window-reset behavior.
    //
    // These tests SHARE the process-global `RATE_LIMITER`, and every call
    // prunes it with `retain(|_, v| now - v.0 < 60)` using the CALLER's
    // `now`. A test stepping its clock forward therefore evicts a
    // concurrently-running test's still-live entry, and a real-clock caller
    // evicts every synthetic-clock entry. Distinct per-test user keys are NOT
    // sufficient — the prune is global. `RATE_LIMIT_TEST_LOCK` serializes
    // them; the distinct `t0` constants below additionally keep each test's
    // window far from its neighbours'.

    #[test]
    fn rate_limit_window_resets_after_60_seconds() {
        let _guard = rate_limit_guard();
        let user = format!("rate-limit-window-reset-{}", std::process::id());
        let limit = 3u32;
        let t0 = 1_000_000i64;
        for _ in 0..limit {
            check_rate_limit_at(&user, limit, t0).expect("within cap must succeed");
        }
        check_rate_limit_at(&user, limit, t0).expect_err("cap must be enforced within the window");
        // Still within the window one second later: still rejected.
        check_rate_limit_at(&user, limit, t0 + 1)
            .expect_err("still within the same 60s window must still be rejected");
        // 60s later: a new window, must allow requests again.
        check_rate_limit_at(&user, limit, t0 + 60)
            .expect("a new window (>= 60s later) must allow requests again");
    }

    #[test]
    fn rate_limit_zero_is_unlimited() {
        let _guard = rate_limit_guard();
        // ZO_ALERT_TEST_SEND_PER_MINUTE=0 documented as "0 = unlimited" —
        // verify the check never rejects regardless of call count, and never
        // touches the rate-limiter map, when the limit is 0.
        let user = format!("rate-limit-zero-is-unlimited-{}", std::process::id());
        for _ in 0..50 {
            check_rate_limit_at(&user, 0, 1_000_000).expect("limit == 0 must never reject");
        }
        assert!(
            !RATE_LIMITER.read().unwrap().contains_key(&user),
            "limit == 0 must return before any user/window bookkeeping"
        );
    }

    #[test]
    fn rate_limit_rejected_call_does_not_consume_quota() {
        let _guard = rate_limit_guard();
        let user = format!("rate-limit-no-consume-on-reject-{}", std::process::id());
        let limit = 3u32;
        let now = 2_000_000i64;
        for _ in 0..limit {
            check_rate_limit_at(&user, limit, now).expect("within cap must succeed");
        }
        // Exceed the cap several times — each rejection must NOT increment
        // the counter, so the window's count stays pinned at `limit`.
        for _ in 0..3 {
            check_rate_limit_at(&user, limit, now).expect_err("over cap must be rejected");
        }
        let count = {
            let map = RATE_LIMITER.read().unwrap();
            map.get(&user).unwrap().1
        };
        assert_eq!(
            count, limit,
            "repeated rejected calls must not inflate the recorded count"
        );
    }

    #[test]
    fn rate_limit_pruning_evicts_expired_entries() {
        let _guard = rate_limit_guard();
        let user = format!("rate-limit-pruning-{}", std::process::id());
        let t0 = 3_000_000i64;
        check_rate_limit_at(&user, 3, t0).expect("first call succeeds");
        assert!(
            RATE_LIMITER.read().unwrap().contains_key(&user),
            "entry recorded after a call"
        );

        // A write from a DIFFERENT user 61s later — opportunistic pruning
        // runs on every write, so the first user's now-expired entry must be
        // gone afterward without that user making another call.
        check_rate_limit_at(&format!("{user}-other"), 3, t0 + 61)
            .expect("other user's call succeeds");

        assert!(
            !RATE_LIMITER.read().unwrap().contains_key(&user),
            "expired entry must be pruned on the next write, bounding the map to active users"
        );
    }
}
