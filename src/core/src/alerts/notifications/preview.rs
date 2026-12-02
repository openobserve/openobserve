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

//! Template preview: post a draft `ContentSpec` and get back the real wire
//! payload plus a normalized FE rendering schema, for any supported channel.
//!
//! **Central requirement:** preview MUST share the same code path as the
//! send path — this module calls the exact same [`resolve_content`] +
//! [`render`] functions Task 9's `send_notification` calls, never a
//! reimplementation. See `preview_uses_production_renderer` below.

use std::collections::HashMap;

use config::meta::alerts::{
    content_spec::ContentSpec,
    level::AlertLevel,
    notification_kind::{NotificationEvent, NotificationKind},
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    STATUS_FIRING, STATUS_RESOLVED,
    context::NotificationContext,
    format::ChannelFormat,
    render::{RenderedMessage, markdown::markdown_to_html, render},
    resolve::{
        LinkRole, empty_variables, escaped_body_markdown, every_variable_blank, resolve_content,
        status_color, substitute_raw, uses_kind_variable, var_value,
    },
};

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct PreviewRequest {
    pub definition: ContentSpec,
    /// "slack" | "teams_adaptivecard" | "teams_messagecard" | "email" |
    /// "webhook" | "discord" | "pagerduty" | "opsgenie" | "servicenow" | "sns"
    pub channel: String,
    /// "critical" | "warning" | "ok" | "no_data" | "single_level" (default)
    #[serde(default)]
    pub severity: Option<String>,
    /// Reserved for the Phase-1b alert-driven sample source; ignored in 1a.
    #[serde(default)]
    pub sample: Option<serde_json::Value>,
    /// Which producer's sample to render with; absent means alert.
    #[serde(default)]
    pub kind: NotificationKind,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = TemplatePreviewResponse)]
pub struct PreviewResponse {
    /// The real wire payload (raw tab).
    pub payload: serde_json::Value,
    /// FE card rendering schema.
    pub preview_model: PreviewModel,
    pub unknown_variables: Vec<String>,
    /// Variables the draft uses that render blank in the previewed kind's sample.
    pub empty_variables: Vec<String>,
    /// Every variable a template of the requested kind can use.
    pub variables: Vec<String>,
    /// `common` and one group per kind whose producer renders templates in this release.
    pub variable_groups: Vec<super::examples::VariableGroup>,
    /// The sample value of every variable in `variable_groups` for the previewed kind.
    pub variable_samples: HashMap<String, String>,
    /// The same samples for every shipped kind, so a kind tab needs no request.
    pub variable_samples_by_kind: HashMap<String, HashMap<String, String>>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PreviewModel {
    pub title: String,
    /// Server-rendered markdown; the FE sanitizes with dompurify.
    pub body_html: String,
    pub fields: Vec<PreviewKv>,
    pub links: Vec<PreviewLink>,
    /// Severity color hex.
    pub color: String,
    pub severity: Option<String>,
    pub footer: String,
    /// The data button label; empty when the server has none for this kind.
    pub footer_label: String,
    /// The object button; `null` when the message has no second system button.
    pub detail: Option<PreviewLink>,
    pub chart_placeholder: bool,
    /// The sample's result rows, column-ordered, as the real message lists them.
    pub rows: Vec<Vec<PreviewKv>>,
    /// Set when the template formats each row; the real message then shows these lines instead
    /// of `rows`.
    pub row_lines: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PreviewKv {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PreviewLink {
    pub label: String,
    pub url: String,
}

/// Error mapped to HTTP 400 by the handler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreviewError {
    UnknownChannel(String),
    UnknownSeverity(String),
    RenderFailed(String),
    /// Draft fails the same content validation `templates::save` applies.
    InvalidContent(String),
}

impl std::fmt::Display for PreviewError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnknownChannel(c) => write!(f, "unknown channel: {c}"),
            Self::UnknownSeverity(s) => write!(
                f,
                "unknown severity: {s} (expected critical, warning, ok, no_data, or single_level)"
            ),
            Self::RenderFailed(e) => write!(f, "preview render failed: {e}"),
            Self::InvalidContent(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for PreviewError {}

/// Map the wire channel string to [`ChannelFormat`].
fn parse_channel(channel: &str) -> Result<ChannelFormat, PreviewError> {
    match channel {
        "slack" => Ok(ChannelFormat::Slack),
        "teams_adaptivecard" => Ok(ChannelFormat::TeamsAdaptiveCard),
        "teams_messagecard" => Ok(ChannelFormat::TeamsMessageCard),
        "email" => Ok(ChannelFormat::Email),
        "webhook" => Ok(ChannelFormat::Webhook),
        "discord" => Ok(ChannelFormat::Discord),
        "pagerduty" => Ok(ChannelFormat::PagerDuty),
        "opsgenie" => Ok(ChannelFormat::Opsgenie),
        "servicenow" => Ok(ChannelFormat::ServiceNow),
        "sns" => Ok(ChannelFormat::Sns),
        other => Err(PreviewError::UnknownChannel(other.to_string())),
    }
}

/// Map the wire severity string to `Option<AlertLevel>`. Absent, empty, or
/// `"single_level"` all mean "no severity axis" (`None`) — design §4.2.1.
fn parse_severity(severity: &Option<String>) -> Result<Option<AlertLevel>, PreviewError> {
    match severity.as_deref() {
        // The editor starts on Critical so the sample Level is never blank.
        None | Some("") | Some("critical") => Ok(Some(AlertLevel::Critical)),
        Some("single_level") => Ok(None),
        Some("warning") => Ok(Some(AlertLevel::Warning)),
        Some("ok") => Ok(Some(AlertLevel::Ok)),
        Some("no_data") => Ok(Some(AlertLevel::NoData)),
        // A typo'd severity must not silently become "no severity axis" — that
        // would render a preview the caller did not ask for and mask a client
        // bug. Same rule as an unknown channel: reject it.
        Some(other) => Err(PreviewError::UnknownSeverity(other.to_string())),
    }
}

/// Deterministic fixture context for previews — no search, no DB lookups, no
/// URL shortening. Fixed sample rows and timestamps so the same request
/// always previews identically.
pub fn synthetic_context(level: Option<AlertLevel>) -> NotificationContext {
    let alert_level_str = match level {
        Some(AlertLevel::Critical) => "critical",
        Some(AlertLevel::Warning) => "warning",
        Some(AlertLevel::Ok) => "ok",
        Some(AlertLevel::NoData) => "no_data",
        None => "",
    }
    .to_string();
    // An Ok preview shows the recovery message, as a live resolved alert sends it.
    let resolved = level == Some(AlertLevel::Ok);

    NotificationContext {
        org_name: "default".into(),
        stream_type: "logs".into(),
        stream_name: "app_logs".into(),
        alert_name: "Sample CPU alert".into(),
        alert_type: "scheduled".into(),
        alert_period: "10".into(),
        alert_operator: ">=".into(),
        alert_threshold: "80".into(),
        alert_count: "2".into(),
        alert_agg_value: "92.5".into(),
        alert_level: alert_level_str,
        alert_status: if resolved {
            STATUS_RESOLVED
        } else {
            STATUS_FIRING
        }
        .to_string(),
        event: if resolved {
            NotificationEvent::Resolved
        } else {
            NotificationEvent::Firing
        },
        episode_id: None,
        recovery_reason: String::new(),
        alert_priority: "P1".into(),
        alert_tags: "infra, prod".into(),
        alert_threshold_crit: "90".into(),
        alert_threshold_warn: "80".into(),
        alert_threshold_operator: ">".into(),
        alert_start_time: "2026-08-01T10:00:00".into(),
        alert_end_time: "2026-08-01T10:10:00".into(),
        alert_start_time_millis: "1785578400000".into(),
        alert_end_time_millis: "1785579000000".into(),
        alert_url: "https://example.openobserve.ai/alerts/sample".into(),
        alert_url_label: "View logs".into(),
        alert_detail_url:
            "https://example.openobserve.ai/web/alerts/detail/sample?org_identifier=default".into(),
        alert_detail_label: "Open alert".into(),
        alert_trigger_time: 1_785_579_000_000_000,
        alert_trigger_time_str: "2026-08-01T10:10:00".into(),
        alert_description: "cpu > 80 for 10m".into(),
        promql_operator: None,
        promql_value: None,
        rows: vec![
            serde_json::from_str(r#"{"host":"web-1","cpu":92.5}"#).unwrap(),
            serde_json::from_str(r#"{"host":"web-2","cpu":88.1}"#).unwrap(),
        ],
        rows_tpl_val: vec![
            serde_json::json!("web-1 92.5"),
            serde_json::json!("web-2 88.1"),
        ],
        row_columns: vec![
            ("host".into(), vec!["web-1".into(), "web-2".into()]),
            ("cpu".into(), vec!["92.5".into(), "88.1".into()]),
        ],
        context_attributes: vec![],
        metadata: vec![],
        group_labels: None,
        level,
        chart_url: None,
        chart_png: None,
        alert_id: String::new(),
        incident_id: String::new(),
        ..Default::default()
    }
}

/// Preview a draft `ContentSpec` for one channel, sharing the exact
/// `resolve_content` + `render` code path the send path uses.
pub fn preview(req: &PreviewRequest) -> Result<PreviewResponse, PreviewError> {
    let format = parse_channel(&req.channel)?;
    let level = parse_severity(&req.severity)?;

    // Hold the draft to the same bar `templates::save` applies. Previewing a
    // spec that cannot be saved would report it as fine and defer the error
    // to the save click — and `preview_model.links` echoes the raw authored
    // URL back to the UI, so it must not carry a hostile scheme either.
    req.definition
        .validate()
        .map_err(PreviewError::InvalidContent)?;

    let ctx = match req.kind {
        NotificationKind::Alert => synthetic_context(level),
        // The selection only picks the sample; its level is the one a live send carries.
        kind => super::examples::example_context_at(kind, level),
    };

    let content = resolve_content(&req.definition, &ctx, format.channel_family());
    let empty_variables = draft_empty_variables(&req.definition, &ctx, format.channel_family());
    let rendered =
        render(format, &content, &ctx).map_err(|e| PreviewError::RenderFailed(e.to_string()))?;

    let payload = match &rendered {
        RenderedMessage::Http { body } => {
            serde_json::from_str(body).unwrap_or(serde_json::Value::Null)
        }
        RenderedMessage::Email {
            subject,
            html,
            text,
        } => serde_json::json!({ "subject": subject, "html": html, "text": text }),
        RenderedMessage::Sns { subject, message } => {
            serde_json::json!({ "subject": subject, "message": message })
        }
    };

    let system = |role: LinkRole| content.links.iter().find(|l| l.role == role);
    let (footer, footer_label) = system(LinkRole::Primary)
        .map(|l| (l.url.clone(), l.label.clone()))
        .unwrap_or_default();
    let detail = system(LinkRole::Detail).map(|l| PreviewLink {
        label: l.label.clone(),
        url: l.url.clone(),
    });

    let preview_model = PreviewModel {
        title: content.title.clone(),
        body_html: markdown_to_html(&escaped_body_markdown(&req.definition, &ctx)),
        fields: content
            .fields
            .iter()
            .map(|(label, value)| PreviewKv {
                label: label.clone(),
                value: value.clone(),
            })
            .collect(),
        links: content
            .links
            .iter()
            .filter(|l| l.role == LinkRole::Authored)
            .map(|l| PreviewLink {
                label: l.label.clone(),
                url: l.url.clone(),
            })
            .collect(),
        // The Slack bar's color, so the preview matches the sent attachment.
        color: status_color(&ctx).to_string(),
        severity: req.severity.clone(),
        footer,
        footer_label,
        detail,
        chart_placeholder: req.definition.chart.enabled,
        rows: content
            .rows
            .iter()
            .map(|row| {
                row.iter()
                    .map(|(label, value)| PreviewKv {
                        label: label.clone(),
                        value: value.clone(),
                    })
                    .collect()
            })
            .collect(),
        row_lines: content.row_lines.clone(),
    };

    let variable_groups = super::examples::variable_groups();
    let variable_samples = variable_samples(&variable_groups, &ctx);
    // The previewed kind keeps the preview's own context, so its values match the Playground.
    let variable_samples_by_kind = super::examples::SHIPPED_KINDS
        .iter()
        .map(|&kind| {
            let samples = if kind == req.kind {
                variable_samples.clone()
            } else {
                let example = super::examples::example_context(kind, false);
                self::variable_samples(&variable_groups, &example)
            };
            (kind.as_str().to_string(), samples)
        })
        .collect();
    Ok(PreviewResponse {
        payload,
        preview_model,
        unknown_variables: content.unknown_variables,
        empty_variables,
        variables: super::examples::variables_for(req.kind),
        variable_samples,
        variable_samples_by_kind,
        variable_groups,
    })
}

/// Each variable's value for `ctx`; `group.<label>` is a pattern, not a variable.
fn variable_samples(
    groups: &[super::examples::VariableGroup],
    ctx: &NotificationContext,
) -> HashMap<String, String> {
    groups
        .iter()
        .flat_map(|g| &g.variables)
        .filter(|name| !name.starts_with("group."))
        .map(|name| (name.clone(), var_value(name, ctx).unwrap_or_default()))
        .collect()
}

/// Every authored surface of the draft that the channel renders, checked for blank variables.
fn draft_empty_variables(
    spec: &ContentSpec,
    ctx: &NotificationContext,
    channel_family: &str,
) -> Vec<String> {
    let title = spec
        .title_overrides
        .get(channel_family)
        .unwrap_or(&spec.title);
    let mut text = vec![title.as_str(), spec.body.as_str()];
    // The field and link rules of `resolve_content`: text that the message drops is not counted.
    let (fields, default_fields) = super::default_template::fields_for(&spec.fields, ctx.kind);
    for f in fields.iter() {
        let hidden = f.show_when.as_ref().is_some_and(|w| !w.matches(ctx.level))
            || (default_fields && !super::default_template::default_field_applies(f, ctx.kind));
        if hidden
            || substitute_raw(&f.value, ctx).0.trim().is_empty()
            || every_variable_blank(&f.value, ctx)
        {
            continue;
        }
        text.extend([f.label.as_str(), f.value.as_str()]);
    }
    let primary_url = ctx.alert_url.trim();
    for l in &spec.links {
        let url = substitute_raw(&l.url, ctx).0;
        let hidden = l.show_when.as_ref().is_some_and(|w| !w.matches(ctx.level));
        let dropped = url.trim().is_empty()
            && (ctx.kind != NotificationKind::Alert || uses_kind_variable(&l.url));
        let repeats_primary = ctx.kind == NotificationKind::Anomaly
            && !primary_url.is_empty()
            && url.trim() == primary_url;
        if hidden || dropped || repeats_primary {
            continue;
        }
        text.extend([l.label.as_str(), l.url.as_str()]);
    }
    empty_variables(&text.join("\n"), ctx)
}

#[cfg(test)]
fn sample_spec() -> ContentSpec {
    ContentSpec {
        title: "{alert_name} fired".into(),
        body: "**{alert_name}** exceeded threshold at {alert_agg_value}".into(),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::content_spec::{ContentField, ContentLink, SeverityFilter};

    use super::*;

    /// A draft whose link scheme `save` would reject must be rejected here
    /// too. Previewing it cleanly and only failing on save teaches the author
    /// the template is fine when it is not (#13742).
    #[test]
    fn preview_rejects_a_draft_the_save_path_would_reject() {
        let mut spec = sample_spec();
        spec.links.push(ContentLink {
            label: "click".into(),
            url: "javascript:alert(1)".into(),
            show_when: None,
        });
        let req = PreviewRequest {
            definition: spec,
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind: Default::default(),
        };
        let err = preview(&req).expect_err("hostile link previewed cleanly");
        assert!(
            err.to_string().contains("click"),
            "error should name the offending link, got: {err}"
        );
    }

    #[test]
    fn an_authored_dot_stays_in_the_slack_title_and_the_card() {
        let req = PreviewRequest {
            definition: ContentSpec {
                title: "{status_dot} {alert_name} fired".into(),
                ..sample_spec()
            },
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind: Default::default(),
        };
        let resp = preview(&req).unwrap();
        let title = resp.payload["blocks"][0]["text"]["text"].as_str().unwrap();
        assert!(title.contains('🔴'), "{title}");
        assert!(!resp.payload["attachments"].as_array().unwrap().is_empty());
        assert!(
            resp.preview_model.title.starts_with("🔴 "),
            "{}",
            resp.preview_model.title
        );
    }

    #[test]
    fn preview_names_the_data_button_and_returns_the_object_button() {
        let req = |kind| PreviewRequest {
            definition: sample_spec(),
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind,
        };
        let alert = preview(&req(NotificationKind::Alert))
            .unwrap()
            .preview_model;
        assert_eq!(alert.footer_label, "View logs");
        let detail = alert.detail.expect("an alert has an object button");
        assert_eq!(detail.label, "Open alert");
        assert!(detail.url.contains("/web/alerts/detail/"));
        assert!(alert.links.iter().all(|l| l.url != detail.url));

        let incident = preview(&req(NotificationKind::Incident))
            .unwrap()
            .preview_model;
        assert_eq!(incident.footer_label, "Open incident");
        assert_eq!(incident.detail.unwrap().label, "Open alert");

        let downtime = preview(&req(NotificationKind::Downtime))
            .unwrap()
            .preview_model;
        assert_eq!(downtime.footer_label, "Open downtime");
        assert!(downtime.detail.is_none());
        let json = serde_json::to_value(&downtime).unwrap();
        assert!(json["detail"].is_null(), "{json}");
    }

    #[test]
    fn preview_uses_production_renderer() {
        let req = PreviewRequest {
            definition: sample_spec(),
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind: Default::default(),
        };
        let resp = preview(&req).unwrap();
        // Same payload the send path would produce for the same spec +
        // synthetic ctx: reconstruct it directly via resolve_content/render.
        let ctx = synthetic_context(Some(AlertLevel::Critical));
        let content = resolve_content(&req.definition, &ctx, "slack");
        let RenderedMessage::Http { body } = render(ChannelFormat::Slack, &content, &ctx).unwrap()
        else {
            panic!()
        };
        assert_eq!(
            resp.payload,
            serde_json::from_str::<serde_json::Value>(&body).unwrap()
        );
    }

    #[test]
    fn severity_picker_drives_show_when() {
        let mut spec = sample_spec();
        spec.fields.push(ContentField {
            label: "runbook".into(),
            value: "x".into(),
            show_when: Some(SeverityFilter {
                levels: vec![AlertLevel::Critical],
            }),
        });
        let crit = preview(&PreviewRequest {
            definition: spec.clone(),
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind: Default::default(),
        })
        .unwrap();
        assert!(
            crit.preview_model
                .fields
                .iter()
                .any(|f| f.label == "runbook")
        );
        // "single_level" → level None → show_when field vanishes (§4.2.1).
        let single = preview(&PreviewRequest {
            definition: spec,
            channel: "slack".into(),
            severity: Some("single_level".into()),
            sample: None,
            kind: Default::default(),
        })
        .unwrap();
        assert!(
            !single
                .preview_model
                .fields
                .iter()
                .any(|f| f.label == "runbook")
        );
    }

    #[test]
    fn an_incident_preview_renders_the_incident_sample_and_lists_the_incident_group() {
        let mut spec = sample_spec();
        spec.body = "{incident_title} on {incident_service}".into();
        let resp = preview(&PreviewRequest {
            definition: spec,
            channel: "slack".into(),
            severity: None,
            sample: None,
            kind: NotificationKind::Incident,
        })
        .unwrap();
        assert!(
            resp.unknown_variables.is_empty(),
            "{:?}",
            resp.unknown_variables
        );
        assert!(resp.variables.iter().any(|v| v == "incident_id"));
        assert!(resp.preview_model.body_html.contains("checkout"));
        let groups: Vec<&str> = resp
            .variable_groups
            .iter()
            .map(|g| g.name.as_str())
            .collect();
        assert_eq!(
            groups,
            [
                "common",
                "alert",
                "incident",
                "anomaly",
                "synthetics",
                "downtime",
                "on_call"
            ]
        );
        let incident = &resp.variable_groups[2];
        assert!(incident.variables.iter().any(|v| v == "incident_severity"));
        assert!(
            !resp.variable_groups[0]
                .variables
                .iter()
                .any(|v| v == "incident_id")
        );
    }

    #[test]
    fn an_alert_variable_is_named_empty_in_a_synthetics_preview_only() {
        let mut spec = sample_spec();
        spec.body = "{alert_name} observed **{alert_agg_value}** over {alert_threshold}".into();
        let request = |kind| PreviewRequest {
            definition: spec.clone(),
            channel: "slack".into(),
            severity: None,
            sample: None,
            kind,
        };
        let synthetics = preview(&request(NotificationKind::Synthetics)).unwrap();
        assert!(
            synthetics
                .empty_variables
                .contains(&"alert_agg_value".to_string())
        );
        assert!(
            synthetics
                .empty_variables
                .contains(&"alert_threshold".to_string())
        );
        assert!(
            !synthetics
                .empty_variables
                .contains(&"alert_name".to_string())
        );
        let alert = preview(&request(NotificationKind::Alert)).unwrap();
        assert!(
            alert.empty_variables.is_empty(),
            "{:?}",
            alert.empty_variables
        );
    }

    #[test]
    fn unknown_variables_reported() {
        let mut spec = sample_spec();
        spec.body = "{alert_name} {alert_time_zzz}".into();
        let resp = preview(&PreviewRequest {
            definition: spec,
            channel: "webhook".into(),
            severity: None,
            sample: None,
            kind: Default::default(),
        })
        .unwrap();
        assert_eq!(resp.unknown_variables, vec!["alert_time_zzz"]);
    }

    #[test]
    fn typo_severity_is_rejected_not_silently_downgraded() {
        // A typo must not quietly render as "no severity axis" — that would
        // show the user a preview they did not ask for and hide a client bug.
        let err = preview(&PreviewRequest {
            definition: sample_spec(),
            channel: "slack".into(),
            severity: Some("criticall".into()),
            sample: None,
            kind: Default::default(),
        })
        .unwrap_err();
        assert!(matches!(err, PreviewError::UnknownSeverity(ref s) if s == "criticall"));

        // Absence, the explicit sentinel, and empty string are the three
        // documented spellings of "single-level" and must render identically —
        // note `preview_model.severity` echoes the request string verbatim, so
        // compare the rendered payload rather than that field.
        let mut payloads = vec![];
        for ok in [
            None,
            Some(String::new()),
            Some("critical".to_string()),
            Some("single_level".to_string()),
        ] {
            let resp = preview(&PreviewRequest {
                definition: sample_spec(),
                channel: "slack".into(),
                severity: ok,
                sample: None,
                kind: Default::default(),
            })
            .expect("documented severity values must be accepted");
            payloads.push(resp.payload);
        }
        // A missing or empty severity previews as Critical, so the sample Level is never blank.
        assert_eq!(payloads[0], payloads[1]);
        assert_eq!(payloads[1], payloads[2]);
    }

    #[test]
    fn severity_picker_drives_example_level_fields() {
        let spec = ContentSpec {
            title: "L:{alert_level} {alert_level_label}".into(),
            ..sample_spec()
        };
        for (kind, expected) in [
            (NotificationKind::Anomaly, "L:warning Warning"),
            (NotificationKind::OnCall, "L:P2 P2"),
            (NotificationKind::Synthetics, "L:"),
        ] {
            let req = PreviewRequest {
                definition: spec.clone(),
                channel: "slack".into(),
                severity: Some("warning".into()),
                sample: None,
                kind,
            };
            let resp = preview(&req).unwrap();
            assert_eq!(resp.preview_model.title.trim(), expected, "{kind:?}");
        }
    }

    #[test]
    fn a_critical_page_and_incident_read_p1_in_their_text() {
        let spec = ContentSpec {
            title: "{alert_name}|{oncall_priority}{incident_severity}|{alert_level_label}".into(),
            ..sample_spec()
        };
        for (kind, expected) in [
            (
                NotificationKind::OnCall,
                "[P1] High error rate on web-logs — checkout|P1|P1",
            ),
            (NotificationKind::Incident, "High error rate|P1|P1"),
        ] {
            let req = PreviewRequest {
                definition: spec.clone(),
                channel: "slack".into(),
                severity: Some("critical".into()),
                sample: None,
                kind,
            };
            let resp = preview(&req).unwrap();
            assert_eq!(resp.preview_model.title, expected, "{kind:?}");
        }
    }

    fn sample_title(kind: NotificationKind, severity: &str, title: &str) -> String {
        let req = PreviewRequest {
            definition: ContentSpec {
                title: title.into(),
                ..sample_spec()
            },
            channel: "slack".into(),
            severity: Some(severity.into()),
            sample: None,
            kind,
        };
        preview(&req).unwrap().preview_model.title
    }

    #[test]
    fn each_playground_priority_reads_its_own_number() {
        // The panel sends P1 to P4 as these four severities, in this order.
        for (severity, priority) in [
            ("critical", "P1"),
            ("warning", "P2"),
            ("single_level", "P3"),
            ("no_data", "P4"),
        ] {
            assert_eq!(
                sample_title(NotificationKind::Incident, severity, "{incident_severity}"),
                priority,
                "incident {severity}"
            );
            assert_eq!(
                sample_title(NotificationKind::OnCall, severity, "{oncall_priority}"),
                priority,
                "on-call {severity}"
            );
        }
    }

    #[test]
    fn a_degraded_or_flaky_check_gets_its_own_sample() {
        let read = |severity: &str| {
            sample_title(
                NotificationKind::Synthetics,
                severity,
                "{status_dot} {alert_name} {alert_status}|{check_status_label}|{check_degraded}|{check_flaky}",
            )
        };
        assert_eq!(
            read("warning"),
            "🟠 checkout API degraded|Degraded|true|false"
        );
        assert_eq!(read("no_data"), "🟠 checkout API flaky|Flaky|false|true");
        assert_eq!(
            read("critical"),
            "🔴 checkout API failing|Failing|false|false"
        );
        assert_eq!(
            read("ok"),
            "🟢 checkout API recovered|Recovered|false|false"
        );
    }

    #[test]
    fn a_playground_sample_carries_the_level_and_event_a_live_send_has() {
        use super::super::examples::example_context_at;
        let at = |kind, level| {
            let ctx = example_context_at(kind, level);
            (ctx.level, ctx.event)
        };
        let firing = NotificationEvent::Firing;
        let notice = NotificationEvent::Informational;
        assert_eq!(
            at(NotificationKind::Incident, Some(AlertLevel::Warning)),
            (Some(AlertLevel::Critical), firing)
        );
        assert_eq!(
            at(NotificationKind::Incident, None),
            (Some(AlertLevel::Warning), firing)
        );
        assert_eq!(at(NotificationKind::OnCall, None), (None, firing));
        // P4 is informational: a live P4 incident has no level.
        assert_eq!(
            at(NotificationKind::Incident, Some(AlertLevel::NoData)),
            (None, firing)
        );
        assert_eq!(
            at(NotificationKind::Synthetics, Some(AlertLevel::NoData)),
            (Some(AlertLevel::Warning), notice)
        );
        assert_eq!(
            at(NotificationKind::Synthetics, Some(AlertLevel::Warning)),
            (Some(AlertLevel::Warning), notice)
        );
    }

    #[test]
    fn a_p4_incident_and_a_p3_page_preview_with_the_blue_dot() {
        assert_eq!(
            sample_title(NotificationKind::Incident, "no_data", "{status_dot}"),
            "🔵"
        );
        assert_eq!(
            sample_title(NotificationKind::OnCall, "single_level", "{status_dot}"),
            "🔵"
        );
        assert_eq!(
            sample_title(NotificationKind::Incident, "single_level", "{status_dot}"),
            "🟠"
        );
    }

    #[test]
    fn an_ok_alert_preview_reads_resolved_in_the_title_and_the_event() {
        let read = |severity: &str| {
            sample_title(
                NotificationKind::Alert,
                severity,
                "{status_dot} {alert_name} {alert_status}|{notification_event}",
            )
        };
        assert_eq!(read("ok"), "🟢 Sample CPU alert resolved|resolved");
        assert_eq!(read("critical"), "🔴 Sample CPU alert firing|firing");
        // The default template, as a new destination previews it: title and Event field agree.
        let model = |severity: &str| {
            let req = PreviewRequest {
                definition: super::super::default_template::compiled_default_content(),
                // Slack drops the dot for its color bar; email keeps it.
                channel: "email".into(),
                severity: Some(severity.into()),
                sample: None,
                kind: NotificationKind::Alert,
            };
            let model = preview(&req).unwrap().preview_model;
            let event = model
                .fields
                .iter()
                .find(|kv| kv.label == "Event")
                .map(|kv| kv.value.clone());
            (model.title, event)
        };
        assert_eq!(
            model("ok"),
            (
                "🟢 Sample CPU alert resolved".into(),
                Some("Resolved".into())
            )
        );
        assert_eq!(
            model("critical"),
            ("🔴 Sample CPU alert firing".into(), Some("Firing".into()))
        );
        let ctx = synthetic_context(Some(AlertLevel::Ok));
        assert_eq!(ctx.event, NotificationEvent::Resolved);
        assert_eq!(ctx.alert_status, "resolved");
        assert_eq!(
            synthetic_context(Some(AlertLevel::Warning)).event,
            NotificationEvent::Firing
        );
    }

    fn rows_request(format: Option<&str>) -> PreviewRequest {
        let mut spec = sample_spec();
        spec.rows = config::meta::alerts::content_spec::RowsSpec {
            enabled: true,
            max: 5,
            columns: Some(vec!["host".into()]),
            format: format.map(str::to_string),
        };
        PreviewRequest {
            definition: spec,
            channel: "slack".into(),
            severity: Some("critical".into()),
            sample: None,
            kind: Default::default(),
        }
    }

    #[test]
    fn the_preview_model_lists_the_rows_the_real_message_lists() {
        let model = preview(&rows_request(None)).unwrap().preview_model;
        assert_eq!(model.row_lines, None);
        let rows: Vec<Vec<(String, String)>> = model
            .rows
            .iter()
            .map(|r| {
                r.iter()
                    .map(|kv| (kv.label.clone(), kv.value.clone()))
                    .collect()
            })
            .collect();
        assert_eq!(
            rows,
            vec![
                vec![("host".to_string(), "web-1".to_string())],
                vec![("host".to_string(), "web-2".to_string())],
            ]
        );
    }

    #[test]
    fn a_row_format_gives_the_preview_its_lines_not_the_columns() {
        let model = preview(&rows_request(Some("{host} at {cpu}")))
            .unwrap()
            .preview_model;
        // The format reads `cpu`, which the selected columns leave out: the lines win, as in email.
        assert_eq!(
            model.row_lines,
            Some(vec![
                "web-1 at 92.5".to_string(),
                "web-2 at 88.1".to_string()
            ])
        );
    }

    #[test]
    fn rows_switched_off_leave_the_preview_without_rows() {
        let mut req = rows_request(Some("{host}"));
        req.definition.rows.enabled = false;
        let model = preview(&req).unwrap().preview_model;
        assert!(model.rows.is_empty());
        assert_eq!(model.row_lines, None);
    }

    #[test]
    fn plain_text_platform_bodies_are_raw_while_preview_html_stays_escaped() {
        let definition = ContentSpec {
            title: "t".into(),
            body: "- {alert_operator} {alert_threshold}".into(),
            ..Default::default()
        };
        for (channel, pointer) in [
            ("opsgenie", "/description"),
            ("pagerduty", "/payload/custom_details/body"),
            ("servicenow", "/description"),
        ] {
            let resp = preview(&PreviewRequest {
                definition: definition.clone(),
                channel: channel.into(),
                severity: Some("critical".into()),
                sample: None,
                kind: Default::default(),
            })
            .unwrap();
            assert_eq!(
                resp.payload.pointer(pointer).and_then(|v| v.as_str()),
                Some("- >= 80"),
                "{channel} payload"
            );
            assert_eq!(
                resp.preview_model.body_html, "<ul>\n<li>&gt;= 80</li>\n</ul>\n",
                "{channel} preview"
            );
        }
    }

    fn preview_of(spec: ContentSpec, channel: &str, kind: NotificationKind) -> PreviewResponse {
        preview(&PreviewRequest {
            definition: spec,
            channel: channel.into(),
            severity: Some("critical".into()),
            sample: None,
            kind,
        })
        .unwrap()
    }

    const KINDS: [NotificationKind; 6] = [
        NotificationKind::Alert,
        NotificationKind::Incident,
        NotificationKind::Anomaly,
        NotificationKind::Synthetics,
        NotificationKind::Downtime,
        NotificationKind::OnCall,
    ];

    #[test]
    fn the_default_previews_without_a_dot_on_slack_and_with_it_on_email() {
        let default = super::super::default_template::compiled_default_content;
        let slack = preview_of(default(), "slack", NotificationKind::Alert);
        assert_eq!(slack.preview_model.title, "Sample CPU alert firing");
        assert!(!slack.preview_model.color.is_empty());
        let email = preview_of(default(), "email", NotificationKind::Alert);
        assert_eq!(email.preview_model.title, "🔴 Sample CPU alert firing");
    }

    #[test]
    fn the_default_has_no_empty_variable_for_any_kind() {
        for kind in KINDS {
            for channel in ["slack", "email"] {
                let got = preview_of(
                    super::super::default_template::compiled_default_content(),
                    channel,
                    kind,
                );
                assert!(
                    got.empty_variables.is_empty(),
                    "{kind:?} {channel}: {got:?}"
                );
            }
        }
    }

    #[test]
    fn a_title_variable_of_another_kind_is_empty_only_for_that_kind() {
        let spec = || ContentSpec {
            title: "{check_name} failed".into(),
            body: String::new(),
            ..Default::default()
        };
        assert_eq!(
            preview_of(spec(), "slack", NotificationKind::Anomaly).empty_variables,
            vec!["check_name".to_string()]
        );
        assert!(
            preview_of(spec(), "slack", NotificationKind::Synthetics)
                .empty_variables
                .is_empty()
        );
    }

    #[test]
    fn a_field_the_renderer_drops_is_not_counted_and_a_shown_field_is() {
        let field = |label: &str, value: &str| ContentField {
            label: label.into(),
            value: value.into(),
            show_when: None,
        };
        let spec = ContentSpec {
            title: "{alert_name}".into(),
            body: String::new(),
            fields: vec![
                field("Threshold", "{alert_operator} {alert_threshold}"),
                field("Owner", "{check_name} on {stream_name}"),
            ],
            ..Default::default()
        };
        let got = preview_of(spec, "slack", NotificationKind::Anomaly);
        assert_eq!(got.empty_variables, vec!["check_name".to_string()]);
    }

    #[test]
    fn the_response_carries_a_sample_for_every_grouped_variable() {
        let got = preview_of(sample_spec(), "slack", NotificationKind::Anomaly);
        for group in &got.variable_groups {
            for name in group.variables.iter().filter(|n| !n.starts_with("group.")) {
                assert!(got.variable_samples.contains_key(name), "{name}");
            }
        }
        assert!(!got.variable_samples.keys().any(|n| n.starts_with("group.")));
        assert!(!got.variable_samples["alert_name"].is_empty());
        assert!(!got.variable_samples["anomaly_headline"].is_empty());
        assert_eq!(got.variable_samples["check_name"], "");
    }

    #[test]
    fn a_blank_valued_field_and_an_anomaly_link_to_alert_url_are_not_counted() {
        let spec = ContentSpec {
            title: "{alert_name}".into(),
            body: String::new(),
            fields: vec![ContentField {
                label: "{check_name}".into(),
                value: String::new(),
                show_when: None,
            }],
            links: vec![ContentLink {
                label: "{check_name}".into(),
                url: "{alert_url}".into(),
                show_when: None,
            }],
            ..Default::default()
        };
        let got = preview_of(spec, "slack", NotificationKind::Anomaly);
        assert!(got.empty_variables.is_empty(), "{:?}", got.empty_variables);
    }

    #[test]
    fn the_preview_color_is_the_slack_bar_color() {
        for severity in ["critical", "warning", "no_data", "ok"] {
            let req = PreviewRequest {
                definition: sample_spec(),
                channel: "slack".into(),
                severity: Some(severity.into()),
                sample: None,
                kind: NotificationKind::Alert,
            };
            let resp = preview(&req).unwrap();
            assert_eq!(
                resp.payload["attachments"][0]["color"], resp.preview_model.color,
                "{severity}"
            );
        }
    }

    #[test]
    fn the_response_carries_the_samples_of_every_kind() {
        let got = preview_of(sample_spec(), "slack", NotificationKind::Anomaly);
        let by_kind = &got.variable_samples_by_kind;
        for kind in KINDS {
            assert!(by_kind.contains_key(kind.as_str()), "{kind:?}");
        }
        // The previewed kind keeps the preview's own samples.
        assert_eq!(by_kind["anomaly"], got.variable_samples);
        let example = super::super::examples::example_context(NotificationKind::Synthetics, false);
        let synthetics = &by_kind["synthetics"];
        assert_eq!(
            synthetics["check_name"],
            var_value("check_name", &example).unwrap_or_default()
        );
        assert!(!synthetics["check_name"].is_empty());
        assert!(!by_kind["on_call"]["oncall_team"].is_empty());
        assert_eq!(by_kind["anomaly"]["check_name"], "");
    }
}
