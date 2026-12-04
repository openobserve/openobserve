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

//! Microsoft Teams renderers — Adaptive Card (Power Automate / Workflows) and
//! the deprecated O365 MessageCard.

use serde_json::{Value, json};

use super::{
    clamp, dispatchable_url,
    markdown::{escape_html, markdown_to_plaintext},
};
use crate::alerts::notifications::{
    NotificationContext,
    resolve::{LinkRole, RenderedContent},
};

const MAX_CARD_ACTIONS: usize = 4;

/// Body only: other surfaces hold raw values, which a markdown parse would cut, such as `>`.
fn card_text(s: &str) -> String {
    markdown_to_plaintext(s)
}

/// A raw value in markdown-capable card text: `](` is broken so it cannot form a link, plain
/// brackets stay.
pub(crate) fn card_raw(s: &str) -> String {
    s.replace("](", "]\\(")
}

pub fn render_teams_adaptive_card(c: &RenderedContent, ctx: &NotificationContext) -> Value {
    let mut body: Vec<Value> = vec![json!({
        "type": "TextBlock",
        "text": card_raw(&c.title),
        "weight": "Bolder",
        "size": "Large",
        "wrap": true,
    })];

    if !c.body_markdown.is_empty() {
        let text = card_text(&c.body_markdown);
        if !text.is_empty() {
            body.push(json!({"type": "TextBlock", "text": text, "wrap": true}));
        }
    }

    if !c.fields.is_empty() {
        let facts: Vec<Value> = c
            .fields
            .iter()
            .map(|(t, v)| json!({"title": card_raw(t), "value": card_raw(v)}))
            .collect();
        body.push(json!({"type": "FactSet", "facts": facts}));
    }

    if let Some(lines) = &c.row_lines {
        if !lines.is_empty() {
            body.push(json!({
                "type": "TextBlock",
                "text": lines.iter().map(|l| card_raw(l)).collect::<Vec<_>>().join("\n\n"),
                "wrap": true,
            }));
        }
    } else if !c.rows.is_empty() {
        let text = c
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|(k, v)| format!("{}: {}", card_raw(k), card_raw(v)))
                    .collect::<Vec<_>>()
                    .join(" · ")
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        if !text.is_empty() {
            body.push(json!({"type": "TextBlock", "text": text, "wrap": true}));
        }
    }

    // Metric-history chart. Teams clients re-fetch image URLs on view, so
    // after the signed URL's expiry the image slot goes blank — accepted in
    // the design (fresh alerts are when the chart matters; the TTL env is
    // the escape hatch).
    if let Some(chart_url) = &ctx.chart_url {
        body.push(json!({
            "type": "Image",
            "url": chart_url,
            "altText": c.title,
        }));
    }

    // `Action.OpenUrl` requires an absolute http(s) URL: a relative one or the
    // blocked placeholder makes Teams reject the card (the same failure class
    // as #13742 on Slack), so an undispatchable link is dropped, not emitted.
    let actions: Vec<Value> = c
        .links
        .iter()
        .filter_map(|link| dispatchable_url(&link.url).map(|url| (link, url)))
        .map(|(link, url)| {
            let mut action = json!({
                "type": "Action.OpenUrl",
                "title": link.display_label(),
                "url": url,
            });
            if link.role == LinkRole::Primary {
                action["style"] = json!("positive");
            }
            action
        })
        .collect();

    json!({
        "type": "message",
        "attachments": [{
            "contentType": "application/vnd.microsoft.card.adaptive",
            "contentUrl": Value::Null,
            "content": {
                "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                "type": "AdaptiveCard",
                "version": "1.4",
                "body": body,
                "actions": actions,
            }
        }]
    })
}

pub fn render_teams_message_card(c: &RenderedContent) -> Value {
    // MessageCard `text` and `activityTitle` ARE rendered as HTML-ish markup
    // by the O365 connector, so values must be entity-encoded here.
    let title = escape_html(&c.title);

    let mut section = json!({
        "activityTitle": title,
        "markdown": false,
    });

    let mut text_parts: Vec<String> = Vec::new();
    if !c.body_markdown.is_empty() {
        let t = escape_html(&card_text(&c.body_markdown)).replace('\n', "<br>");
        if !t.is_empty() {
            text_parts.push(t);
        }
    }
    if let Some(lines) = &c.row_lines {
        if !lines.is_empty() {
            text_parts.push(
                lines
                    .iter()
                    .map(|l| escape_html(l))
                    .collect::<Vec<_>>()
                    .join("<br>"),
            );
        }
    } else if !c.rows.is_empty() {
        let t = c
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|(k, v)| format!("{}: {}", escape_html(k), escape_html(v)))
                    .collect::<Vec<_>>()
                    .join(" &middot; ")
            })
            .collect::<Vec<_>>()
            .join("<br>");
        if !t.is_empty() {
            text_parts.push(t);
        }
    }
    // `OpenUri` targets must be absolute http(s) URIs — the O365 connector
    // rejects anything else, so undispatchable links are dropped (see #13742).
    let dispatchable: Vec<_> = c
        .links
        .iter()
        .filter_map(|link| dispatchable_url(&link.url).map(|url| (link, url)))
        .collect();
    // MessageCard allows four actions, so authored links past that become text links.
    let mut room =
        MAX_CARD_ACTIONS.saturating_sub(dispatchable.iter().filter(|(l, _)| l.reserved).count());
    let mut actions = Vec::new();
    let mut overflow = Vec::new();
    for (link, url) in dispatchable {
        let label = if link.label.is_empty() {
            link.display_label().to_string()
        } else {
            escape_html(&link.label)
        };
        if !link.reserved && room == 0 {
            overflow.push(format!("<a href=\"{}\">{label}</a>", escape_html(url)));
            continue;
        }
        if !link.reserved {
            room -= 1;
        }
        actions.push(json!({
            "@type": "OpenUri",
            "name": label,
            "targets": [{"os": "default", "uri": url}],
        }));
    }
    if !overflow.is_empty() {
        text_parts.push(overflow.join(" &middot; "));
    }

    section["text"] = json!(text_parts.join("<br><br>"));

    if !c.fields.is_empty() {
        section["facts"] = json!(
            c.fields
                .iter()
                .map(|(n, v)| json!({"name": escape_html(n), "value": escape_html(v)}))
                .collect::<Vec<_>>()
        );
    }

    json!({
        "@type": "MessageCard",
        "@context": "http://schema.org/extensions",
        // `summary` is the notification-toast line; MessageCard rejects a card
        // with neither text nor summary, and it must never be empty.
        "summary": clamp(&title, 200),
        "sections": [section],
        "potentialAction": actions,
    })
}
