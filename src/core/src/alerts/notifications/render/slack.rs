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

//! Slack Block Kit renderer (§5.2).

use config::meta::slack::{STATUS_DOTS, TEST_MARKER};
use serde_json::{Value, json};

use super::{
    clamp, dispatchable_url,
    markdown::{escape_mrkdwn, guard_leading_blockquote, markdown_to_mrkdwn},
};
use crate::alerts::notifications::{
    NotificationContext,
    resolve::{Link, LinkRole, RenderedContent, status_color, status_dot},
};

/// Block Kit's hard cap on `fields` per section block.
const MAX_SECTION_FIELDS: usize = 10;
/// Block Kit's hard cap on `plain_text` in a header block.
const HEADER_MAX: usize = 150;
/// Conservative cap on a mrkdwn section's text (Slack's limit is 3000).
const SECTION_TEXT_MAX: usize = 3000;
/// Block Kit's hard cap on elements in an `actions` block.
const MAX_ACTION_ELEMENTS: usize = 5;
/// A context block holds 10 elements; one is kept for the "more links" count.
const MAX_CONTEXT_LINKS: usize = 9;

pub fn render_slack(c: &RenderedContent, ctx: &NotificationContext) -> Value {
    let mut blocks: Vec<Value> = Vec::new();

    if !c.body_markdown.is_empty() {
        let text = clamp(&markdown_to_mrkdwn(&c.body_markdown), SECTION_TEXT_MAX);
        if !text.is_empty() {
            blocks.push(json!({"type": "section", "text": {"type": "mrkdwn", "text": text}}));
        }
    }

    if !c.fields.is_empty() {
        let fields: Vec<Value> = c
            .fields
            .iter()
            .take(MAX_SECTION_FIELDS)
            .map(|(label, value)| {
                json!({
                    "type": "mrkdwn",
                    "text": format!(
                        "*{}*\n{}",
                        escape_mrkdwn(label),
                        guard_leading_blockquote(&escape_mrkdwn(value))
                    ),
                })
            })
            .collect();
        blocks.push(json!({"type": "section", "fields": fields}));
    }

    if let Some(lines) = &c.row_lines {
        if !lines.is_empty() {
            let text = lines
                .iter()
                .map(|l| guard_leading_blockquote(&escape_mrkdwn(l)).into_owned())
                .collect::<Vec<_>>()
                .join("\n");
            blocks.push(json!({
                "type": "section",
                "text": {"type": "mrkdwn", "text": clamp(&text, SECTION_TEXT_MAX)}
            }));
        }
    } else if !c.rows.is_empty() {
        let text = c
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|(k, v)| format!("`{}` {}", escape_mrkdwn(k), escape_mrkdwn(v)))
                    .collect::<Vec<_>>()
                    .join(" · ")
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            blocks.push(json!({
                "type": "section",
                "text": {"type": "mrkdwn", "text": clamp(&text, SECTION_TEXT_MAX)}
            }));
        }
    }

    let mut tail_blocks: Vec<Value> = Vec::new();

    // Slack validates every button `url` server-side and rejects the WHOLE
    // message with `400 invalid_attachments` if one is not an absolute
    // http(s) URL — losing the alert entirely (#13742). A link that cannot be
    // dispatched is therefore DROPPED here rather than emitted: the alert is
    // worth more than the button. This filter runs BEFORE the 5-element cap
    // so a dropped link frees its slot for a deliverable one.
    let deliverable: Vec<(&Link, &str)> = c
        .links
        .iter()
        .filter_map(|link| dispatchable_url(&link.url).map(|url| (link, url)))
        .collect();

    if !deliverable.is_empty() {
        // Reserved links (Primary, Detail or a stand-in) take slots first; authored ones fill the
        // rest in template order, and the ones that do not fit go to a context block.
        let reserved = deliverable.iter().filter(|(l, _)| l.reserved).count();
        let author_cap = MAX_ACTION_ELEMENTS.saturating_sub(reserved.min(MAX_ACTION_ELEMENTS));
        let mut authored_kept = 0usize;
        let mut overflow: Vec<(&Link, &str)> = Vec::new();
        let mut elements: Vec<Value> = Vec::new();
        for (link, url) in &deliverable {
            if !link.reserved {
                authored_kept += 1;
                if authored_kept > author_cap {
                    overflow.push((link, url));
                    continue;
                }
            }
            if elements.len() == MAX_ACTION_ELEMENTS {
                continue;
            }
            let mut button = json!({
                "type": "button",
                "text": {"type": "plain_text", "text": clamp(link.display_label(), 75)},
                "url": url,
            });
            if link.role == LinkRole::Primary {
                button["style"] = json!("primary");
            }
            elements.push(button);
        }
        tail_blocks.push(json!({"type": "actions", "elements": elements}));
        if let Some(block) = overflow_context_block(&overflow) {
            tail_blocks.push(block);
        }
    }

    // Metric-history chart (stateless signed render URL — Slack's image
    // proxy fetches it once within seconds and caches it permanently; the
    // URL itself expires minutes later). Placed LAST, after the action
    // buttons: if the fold ever does engage on this half, it must swallow
    // the (already-seen-shape) chart bottom edge, never the
    // "View in OpenObserve" button.
    if let Some(chart_url) = &ctx.chart_url {
        tail_blocks.push(json!({
            "type": "image",
            "image_url": chart_url,
            "alt_text": clamp(&c.title, HEADER_MAX),
        }));
    }

    // Slack drops an attachment whose blocks are empty, so an empty part is not sent.
    let color = status_color(ctx);
    let attachments: Vec<Value> = [blocks, tail_blocks]
        .into_iter()
        .filter(|part| !part.is_empty())
        .map(|part| json!({"color": color, "blocks": part}))
        .collect();
    // The default drops its dot through a Slack title override; an authored dot stays.
    json!({
        "text": push_text(&c.title, ctx),
        "blocks": [title_block(&c.title, ctx)],
        "attachments": attachments,
    })
}

/// Slack mobile push previews read only top-level `text`; without it a message with top-level
/// blocks shows "[no preview available]". The bar color has no text, so the dot carries it here.
fn push_text(title: &str, ctx: &NotificationContext) -> String {
    let title = [title, ctx.alert_name.as_str()]
        .into_iter()
        .map(str::trim)
        .find(|t| !t.is_empty())
        .unwrap_or("OpenObserve");
    let text = escape_mrkdwn(&clamp(title, HEADER_MAX));
    let body = title
        .strip_prefix(TEST_MARKER)
        .unwrap_or(title)
        .trim_start();
    if STATUS_DOTS.iter().any(|dot| body.starts_with(dot)) {
        text
    } else {
        format!("{} {text}", status_dot(ctx))
    }
}

fn title_block(title: &str, ctx: &NotificationContext) -> Value {
    // mrkdwn link syntax breaks on `|` and `>`, so such a title, or an alert URL that is not
    // absolute http(s), falls back to the plain `header` block.
    let title_url = dispatchable_url(&ctx.alert_url).unwrap_or_default();
    let linked = format!(
        "*<{}|{}>*",
        title_url,
        escape_mrkdwn(&clamp(title, HEADER_MAX)),
    );
    // Slack refuses the whole message for a section over its limit; the data button keeps the URL.
    if !title_url.is_empty()
        && !title_url.contains(['|', '>', '<'])
        && !title.contains('|')
        && linked.chars().count() <= SECTION_TEXT_MAX
    {
        json!({
            "type": "section",
            "text": {"type": "mrkdwn", "text": linked}
        })
    } else {
        // `plain_text` renders literally, so encoding `&`/`<`/`>` here would show the entities.
        json!({
            "type": "header",
            "text": {"type": "plain_text", "text": clamp(title, HEADER_MAX), "emoji": true}
        })
    }
}

/// Authored links that found no button slot, one mrkdwn element each, never cut.
/// A link too long for one text object is counted in the last element instead.
pub(crate) fn overflow_context_block(links: &[(&Link, &str)]) -> Option<Value> {
    if links.is_empty() {
        return None;
    }
    let mut elements: Vec<Value> = Vec::new();
    let mut hidden = 0usize;
    for (link, url) in links {
        let text = format!(
            "<{}|{}>",
            mrkdwn_link_url(url),
            mrkdwn_link_label(link.display_label())
        );
        if elements.len() < MAX_CONTEXT_LINKS && text.chars().count() <= SECTION_TEXT_MAX {
            elements.push(json!({"type": "mrkdwn", "text": text}));
        } else {
            hidden += 1;
        }
    }
    if hidden > 0 {
        let noun = if hidden == 1 { "link" } else { "links" };
        elements.push(json!({"type": "mrkdwn", "text": format!("{hidden} more {noun} not shown")}));
    }
    Some(json!({"type": "context", "elements": elements}))
}

/// Slack decodes `&amp;` in mrkdwn, and `|`, `<` and `>` end a link, so the URL escapes all four.
fn mrkdwn_link_url(url: &str) -> String {
    url.replace('&', "&amp;")
        .replace('|', "%7C")
        .replace('<', "%3C")
        .replace('>', "%3E")
}

/// The label is entity-escaped, and a `|` that would end it early becomes a look-alike.
fn mrkdwn_link_label(label: &str) -> String {
    escape_mrkdwn(label).replace('|', "\u{ff5c}")
}

// ---------------------------------------------------------------------------
// Send-time image fallback (used by `crate::alerts::alert`)
//
// Slack validates every `image` block's URL server-side at post time: if its
// image proxy cannot fetch the URL (VPN-only `ZO_WEB_URL`, private DNS), it
// rejects the ENTIRE message with `400 invalid_attachments` — live-verified
// against a real webhook with both a private IP and an NXDOMAIN host. Without
// recovery the alert is silently lost and every scheduler retry bounces the
// same way.
// ---------------------------------------------------------------------------

/// Epoch-seconds of the last Slack rejection caused by an unfetchable image
/// URL; 0 = never. Process-wide by design: Slack's proxy fetches from the
/// public internet, so whether it can reach this deployment is a property of
/// `ZO_WEB_URL`, not of any one destination — one bounced send proves every
/// Slack send will bounce.
static IMAGES_UNDELIVERABLE_AT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// How long sends keep pre-stripping images after a rejection before probing
/// with a full payload again. Bounds the cost of an unreachable URL to one
/// wasted POST per hour, and self-heals within the hour once it's fixed.
const IMAGES_RETRY_SECS: u64 = 3600;

/// Record that Slack just rejected a message because it could not fetch our
/// image URL.
pub fn mark_images_undeliverable(now_secs: u64) {
    IMAGES_UNDELIVERABLE_AT.store(now_secs, std::sync::atomic::Ordering::Relaxed);
}

/// True while sends should pre-strip image blocks instead of paying a
/// guaranteed reject-and-resend round trip.
pub fn images_undeliverable(now_secs: u64) -> bool {
    let at = IMAGES_UNDELIVERABLE_AT.load(std::sync::atomic::Ordering::Relaxed);
    at != 0 && now_secs.saturating_sub(at) < IMAGES_RETRY_SECS
}

/// Outcome of stripping a payload's image blocks.
pub struct StrippedPayload {
    /// The payload with every `image` block removed.
    pub msg: String,
    /// Whether any stripped image pointed at OUR `web_url`.
    ///
    /// Only such an image is evidence about *this deployment's* reachability
    /// from Slack's proxy. A custom template embedding a third-party image
    /// that Slack rejects says nothing about `ZO_WEB_URL`, so it must not
    /// trip the process-wide suppression flag or claim that diagnosis in the
    /// log — see `mark_images_undeliverable`.
    pub had_web_url_image: bool,
}

/// True when `url` sits under `base` — matching at a component boundary, not
/// as a bare prefix.
///
/// `starts_with` alone would treat `https://o2.example.attacker.test/x` as
/// living under `https://o2.example`, mis-attributing someone else's image to
/// this deployment. The character after the base must therefore end the
/// authority (`/`, `?`, `#`) or the URL must be exactly the base.
///
/// Scheme and host are ASCII case-insensitive (RFC 3986), so the comparison is
/// too — otherwise `ZO_WEB_URL=https://O2.example` would never match the chart
/// URL and image suppression would silently never engage.
fn url_has_base(url: &str, base: &str) -> bool {
    let base = base.trim_end_matches('/');
    // `get` rather than slicing: a multi-byte character straddling
    // `base.len()` would panic on a raw index.
    let Some(head) = url.get(..base.len()) else {
        return false;
    };
    // Only the scheme+authority is case-insensitive; the path is not. `base`
    // is a bare origin in practice, so comparing its whole length is correct.
    if !head.eq_ignore_ascii_case(base) {
        return false;
    }
    let rest = &url[base.len()..];
    rest.is_empty() || rest.starts_with(['/', '?', '#'])
}

/// Remove every `image` block from a Slack payload — top-level `blocks` and
/// each attachment's `blocks` — dropping any attachment left with no blocks
/// (an empty-`blocks` attachment renders a bare color stripe fragment).
/// Returns `None` when the payload isn't JSON or has no image block, i.e.
/// when stripping cannot change the outcome.
pub fn strip_image_blocks(msg: &str) -> Option<StrippedPayload> {
    strip_image_blocks_with_base(msg, &config::get_config().common.web_url)
}

/// [`strip_image_blocks`] with the `web_url` injected, so tests need no global
/// config. `web_url_base` empty ⇒ no image can be attributed to us.
pub fn strip_image_blocks_with_base(msg: &str, web_url_base: &str) -> Option<StrippedPayload> {
    let mut v: Value = serde_json::from_str(msg).ok()?;
    let mut removed = false;
    let mut had_web_url_image = false;
    let mut strip = |blocks: &mut Vec<Value>| {
        let before = blocks.len();
        blocks.retain(|b| {
            let is_image = b.get("type").and_then(Value::as_str) == Some("image");
            if is_image
                && !web_url_base.is_empty()
                && b.get("image_url")
                    .and_then(Value::as_str)
                    .is_some_and(|u| url_has_base(u, web_url_base))
            {
                had_web_url_image = true;
            }
            !is_image
        });
        removed |= blocks.len() != before;
    };
    if let Some(blocks) = v.get_mut("blocks").and_then(Value::as_array_mut) {
        strip(blocks);
    }
    if let Some(attachments) = v.get_mut("attachments").and_then(Value::as_array_mut) {
        for a in attachments.iter_mut() {
            if let Some(blocks) = a.get_mut("blocks").and_then(Value::as_array_mut) {
                strip(blocks);
            }
        }
        // A legacy attachment (no `blocks` key) is its own content — keep it.
        attachments.retain(|a| {
            a.get("blocks")
                .and_then(Value::as_array)
                .is_none_or(|b| !b.is_empty())
        });
    }
    removed.then(|| StrippedPayload {
        msg: v.to_string(),
        had_web_url_image,
    })
}

/// Test view of a rendered body: top-level blocks, then every attachment's blocks, in order.
#[cfg(test)]
pub(crate) fn flat_blocks(v: &Value) -> Value {
    let top = v["blocks"].as_array().cloned().unwrap_or_default();
    let blocks: Vec<Value> = top
        .into_iter()
        .chain(
            v["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|a| a["blocks"].as_array().cloned().unwrap_or_default()),
        )
        .collect();
    json!({ "blocks": blocks })
}

#[cfg(test)]
mod tests {
    use super::*;

    const BASE: &str = "https://o2.example";

    fn strip(msg: &str) -> Option<StrippedPayload> {
        strip_image_blocks_with_base(msg, BASE)
    }

    #[test]
    fn push_text_is_escaped_clamped_and_never_empty() {
        use config::meta::alerts::notification_kind::NotificationKind;

        use crate::alerts::notifications::examples::example_context;
        let mut ctx = example_context(NotificationKind::Alert, false);
        assert_eq!(
            push_text("cpu <high> & hot", &ctx),
            "🔴 cpu &lt;high&gt; &amp; hot"
        );
        assert_eq!(
            push_text(&"x".repeat(400), &ctx).chars().count(),
            HEADER_MAX + 2
        );
        ctx.alert_name = "disk full".into();
        assert_eq!(push_text("  ", &ctx), "🔴 disk full");
        ctx.alert_name.clear();
        assert_eq!(push_text("", &ctx), "🔴 OpenObserve");
    }

    #[test]
    fn push_text_leads_with_the_bar_severity_dot_once() {
        use config::meta::alerts::notification_kind::NotificationKind;

        use crate::alerts::notifications::examples::example_context;
        let firing = example_context(NotificationKind::Alert, false);
        let resolved = example_context(NotificationKind::Alert, true);
        let notice = example_context(NotificationKind::Downtime, false);
        assert_eq!(push_text("cpu", &firing), "🔴 cpu");
        assert_eq!(push_text("cpu", &resolved), "🟢 cpu");
        assert_eq!(push_text("window", &notice), "🔵 window");
        assert_eq!(push_text("🟠 cpu", &firing), "🟠 cpu");
        assert_eq!(push_text("[TEST] 🔴 cpu", &firing), "[TEST] 🔴 cpu");
        assert_eq!(push_text("[TEST] cpu", &firing), "🔴 [TEST] cpu");
    }

    #[test]
    fn strip_removes_image_blocks_but_keeps_attachments_with_content() {
        let msg = r##"{"attachments":[
            {"color":"#c00","blocks":[{"type":"section"}]},
            {"color":"#c00","blocks":[{"type":"actions"},{"type":"image","image_url":"http://x/c.png","alt_text":"t"}]}
        ]}"##;
        let out = strip(msg).unwrap().msg;
        let v: Value = serde_json::from_str(&out).unwrap();
        let attachments = v["attachments"].as_array().unwrap();
        assert_eq!(attachments.len(), 2, "actions attachment must survive");
        assert_eq!(attachments[1]["blocks"].as_array().unwrap().len(), 1);
        assert!(!out.contains("\"image\""));
    }

    #[test]
    fn strip_drops_attachment_left_empty() {
        let msg = r##"{"attachments":[
            {"color":"#c00","blocks":[{"type":"section"}]},
            {"color":"#c00","blocks":[{"type":"image","image_url":"http://x/c.png","alt_text":"t"}]}
        ]}"##;
        let v: Value = serde_json::from_str(&strip(msg).unwrap().msg).unwrap();
        assert_eq!(v["attachments"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn strip_handles_top_level_blocks_from_custom_templates() {
        let msg =
            r#"{"blocks":[{"type":"section"},{"type":"image","image_url":"u","alt_text":"t"}]}"#;
        let v: Value = serde_json::from_str(&strip(msg).unwrap().msg).unwrap();
        assert_eq!(v["blocks"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn strip_returns_none_when_nothing_to_do() {
        assert!(strip(r#"{"attachments":[{"blocks":[{"type":"section"}]}]}"#).is_none());
        assert!(strip("not json").is_none());
        assert!(strip(r#"{"text":"plain"}"#).is_none());
    }

    /// The process-wide chart suppression may only engage on evidence about
    /// THIS deployment: an image we generated, pointing at our `web_url`.
    ///
    /// Attributing a third-party image's rejection to `ZO_WEB_URL` would both
    /// suppress legitimate charts for an hour across every alert and send the
    /// operator to "fix" a `web_url` that was never broken.
    #[test]
    fn only_our_own_image_url_is_evidence_about_web_url_reachability() {
        // Our chart render URL: attributable.
        let ours = format!(
            r#"{{"attachments":[{{"blocks":[{{"type":"image","image_url":"{BASE}/api/v2/default/alerts/charts/render?d=x","alt_text":"c"}}]}}]}}"#
        );
        assert!(strip(&ours).unwrap().had_web_url_image);

        // A custom template's third-party image: NOT attributable.
        let theirs = r#"{"attachments":[{"blocks":[{"type":"image","image_url":"https://cdn.example/logo.png","alt_text":"c"}]}]}"#;
        assert!(!strip(theirs).unwrap().had_web_url_image);

        // A lookalike host must not be mistaken for ours.
        let lookalike = r#"{"attachments":[{"blocks":[{"type":"image","image_url":"https://o2.example.attacker.test/x.png","alt_text":"c"}]}]}"#;
        assert!(
            !strip(lookalike).unwrap().had_web_url_image,
            "prefix match must not be fooled by a lookalike host"
        );

        // Mixed payload: one of ours among others still counts as evidence.
        let mixed = format!(
            r#"{{"blocks":[{{"type":"image","image_url":"https://cdn.example/a.png","alt_text":"a"}},{{"type":"image","image_url":"{BASE}/api/v2/x","alt_text":"b"}}]}}"#
        );
        assert!(strip(&mixed).unwrap().had_web_url_image);

        // An unset web_url can attribute nothing to us.
        let unset = strip_image_blocks_with_base(&ours, "").unwrap();
        assert!(!unset.had_web_url_image);

        // Scheme and host are case-insensitive (RFC 3986): a `ZO_WEB_URL`
        // written with different casing must still match, or suppression
        // would silently never engage on that deployment.
        let cased = strip_image_blocks_with_base(&ours, "HTTPS://O2.example").unwrap();
        assert!(cased.had_web_url_image, "host comparison must ignore case");

        // A trailing slash on the configured base must not break matching.
        let slashed = strip_image_blocks_with_base(&ours, &format!("{BASE}/")).unwrap();
        assert!(slashed.had_web_url_image);

        // A multi-byte character where the base boundary falls must not panic.
        let multibyte =
            r#"{"blocks":[{"type":"image","image_url":"https://o2.exampleé/x","alt_text":"c"}]}"#;
        assert!(!strip(multibyte).unwrap().had_web_url_image);
    }

    #[test]
    fn undeliverable_flag_trips_then_expires_after_retry_window() {
        assert!(!images_undeliverable(999));
        mark_images_undeliverable(1_000);
        assert!(images_undeliverable(1_000));
        assert!(images_undeliverable(1_000 + IMAGES_RETRY_SECS - 1));
        assert!(!images_undeliverable(1_000 + IMAGES_RETRY_SECS));
    }

    #[test]
    fn the_title_sits_above_a_bar_in_the_dot_color_and_keeps_an_authored_dot() {
        use config::meta::alerts::notification_kind::NotificationEvent;

        use super::{Link, RenderedContent};
        let content = |body: &str, links: Vec<Link>| RenderedContent {
            title: "🟠 cpu".into(),
            body_markdown: body.into(),
            fields: vec![],
            links,
            rows: vec![],
            row_lines: None,
            severity: None,
            unknown_variables: vec![],
        };
        let ctx = NotificationContext {
            level: Some(config::meta::alerts::level::AlertLevel::Warning),
            ..Default::default()
        };
        let v = render_slack(
            &content(
                "cpu high",
                vec![Link::authored("Runbook", "https://rb.example/x")],
            ),
            &ctx,
        );
        let top = v["blocks"].as_array().unwrap();
        assert_eq!(top.len(), 1, "{v}");
        assert_eq!(top[0]["text"]["text"], "🟠 cpu", "{v}");
        let attachments = v["attachments"].as_array().unwrap();
        assert_eq!(attachments.len(), 2, "{v}");
        assert!(attachments.iter().all(|a| a["color"] == "#F2952F"), "{v}");
        assert_eq!(attachments[0]["blocks"][0]["text"]["text"], "cpu high");
        assert_eq!(attachments[1]["blocks"][0]["type"], "actions");

        let resolved = NotificationContext {
            event: NotificationEvent::Resolved,
            ..ctx.clone()
        };
        let v = render_slack(
            &content("", vec![Link::authored("Runbook", "https://rb.example/x")]),
            &resolved,
        );
        let attachments = v["attachments"].as_array().unwrap();
        assert_eq!(
            attachments.len(),
            1,
            "an attachment with no blocks is never sent: {v}"
        );
        assert_eq!(attachments[0]["color"], "#2EB67D");
        assert_eq!(attachments[0]["blocks"][0]["type"], "actions");
    }

    #[test]
    fn a_title_with_no_bar_keeps_its_dot() {
        use super::RenderedContent;
        let c = RenderedContent {
            title: "🔴 cpu".into(),
            body_markdown: String::new(),
            fields: vec![],
            links: vec![],
            rows: vec![],
            row_lines: None,
            severity: None,
            unknown_variables: vec![],
        };
        let v = render_slack(&c, &NotificationContext::default());
        assert_eq!(v["attachments"], json!([]), "{v}");
        assert_eq!(v["blocks"][0]["text"]["text"], "🔴 cpu", "{v}");
    }
}
