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

//! The one compiled default every kind falls back to (amendment A, D3).
//!
//! It is literal Rust rather than a database row, so resolution never dead-ends on a fresh
//! org or a seeding race. `prebuilt_default` is its seeded read only copy, kept identical by test.
//! A field whose variables are blank for a kind hides, so each kind shows only its own facts.

use config::{
    META_ORG_ID,
    meta::{
        alerts::{
            content_spec::{ChartSpec, ContentField, ContentLink, ContentSpec, RowsSpec},
            notification_kind::NotificationKind,
        },
        destinations::{Template, TemplateKind, TemplateType},
    },
};
use db::alerts::templates::TemplateError;

/// Reserved name of the compiled default's seeded copy.
pub const DEFAULT_CONTENT_TEMPLATE_NAME: &str = infra::table::templates::DEFAULT_TEMPLATE_NAME;

/// A result column of the same name fills a field first, so these show for an anomaly only.
const ANOMALY_FIELDS: [(&str, &str); 3] = [
    ("Expected", "{expected_lower} to {expected_upper}"),
    ("Change", "{value_change_percent}%"),
    ("Started", "{anomaly_started}"),
];
/// An anomaly speaks in its metric's units, so this field shows for every other kind only.
const SCORE_FIELD: (&str, &str) = ("Score", "{anomaly_score}");

/// The field superset in the amendment's order; Slack shows at most ten, and no kind fills more.
const FIELDS: [(&str, &str); 20] = [
    ("Level", "{alert_level_label}"),
    ("Event", "{notification_event_label}"),
    ("Stream", "{stream_name}"),
    ("Threshold", "{alert_operator} {alert_threshold}"),
    ("Value", "{alert_agg_value}"),
    SCORE_FIELD,
    ANOMALY_FIELDS[0],
    ANOMALY_FIELDS[1],
    ANOMALY_FIELDS[2],
    ("Check", "{check_name} ({check_type})"),
    ("Target", "{check_target}"),
    ("Status", "{check_status_label}"),
    ("Locations", "{check_locations_line}"),
    ("Environments", "{check_environments}"),
    ("Error", "{check_error}"),
    ("Window", "{downtime_window}"),
    ("Muted", "{downtime_targets}"),
    ("Team", "{oncall_team}"),
    ("Reason", "{oncall_reason}"),
    ("Time", "{alert_trigger_time_utc}"),
];

/// The field list of the default before the anomaly fields, from main 83d4ccbfe8 (#16323).
const MAIN_FIELDS: [(&str, &str); 17] = [
    ("Level", "{alert_level_label}"),
    ("Event", "{notification_event_label}"),
    ("Stream", "{stream_name}"),
    ("Threshold", "{alert_operator} {alert_threshold}"),
    ("Value", "{alert_agg_value}"),
    SCORE_FIELD,
    ("Check", "{check_name} ({check_type})"),
    ("Target", "{check_target}"),
    ("Status", "{check_status_label}"),
    ("Locations", "{check_locations_line}"),
    ("Environments", "{check_environments}"),
    ("Error", "{check_error}"),
    ("Window", "{downtime_window}"),
    ("Muted", "{downtime_targets}"),
    ("Team", "{oncall_team}"),
    ("Reason", "{oncall_reason}"),
    ("Time", "{alert_trigger_time_utc}"),
];

/// The anomaly Expected field before o2-enterprise#3763, whose "L-U" misread a negative lower.
const PRIOR_EXPECTED_FIELD: (&str, &str) = ("Expected", "{expected_lower}-{expected_upper}");

/// `FIELDS` as it was before o2-enterprise#3763: a saved copy of it is still the default.
const PRIOR_FIELDS: [(&str, &str); 20] = {
    let mut fields = FIELDS;
    fields[6] = PRIOR_EXPECTED_FIELD;
    fields
};

/// The fields a send of `kind` renders, and whether they are the default's, whose selection
/// applies; an anomaly through a copy of main's default gets the current default's fields, and
/// every kind through a copy of the pre-#3763 default gets them too.
pub fn fields_for(
    fields: &[ContentField],
    kind: NotificationKind,
) -> (std::borrow::Cow<'_, [ContentField]>, bool) {
    use std::borrow::Cow;
    if same_list(fields, &FIELDS) {
        return (Cow::Borrowed(fields), true);
    }
    if same_list(fields, &PRIOR_FIELDS)
        || (kind == NotificationKind::Anomaly && same_list(fields, &MAIN_FIELDS))
    {
        return (Cow::Owned(compiled_default_content().fields), true);
    }
    (Cow::Borrowed(fields), false)
}

/// Whether `field` of the default's field list applies to a send of `kind`.
pub fn default_field_applies(field: &ContentField, kind: NotificationKind) -> bool {
    let is = |(label, value): &(&str, &str)| field.label == *label && field.value == *value;
    if kind == NotificationKind::Anomaly {
        !is(&SCORE_FIELD)
    } else {
        !ANOMALY_FIELDS.iter().any(is)
    }
}

/// Terminal fallback, infallible by construction (asserted by test).
pub fn compiled_default_content() -> ContentSpec {
    ContentSpec {
        title: "{status_dot} {alert_name} {alert_status}".into(),
        // Slack draws the severity as the attachment color bar, so its title drops the dot.
        title_overrides: [(
            "slack".to_string(),
            "{alert_name} {alert_status}".to_string(),
        )]
        .into_iter()
        .collect(),
        body: "{alert_description}".into(),
        fields: FIELDS
            .iter()
            .map(|(label, value)| ContentField {
                label: (*label).into(),
                value: (*value).into(),
                show_when: None,
            })
            .collect(),
        rows: RowsSpec {
            enabled: true,
            max: 5,
            columns: None,
            format: None,
            count_hidden: false,
        },
        // An anomaly's alert_url is this explore link, so resolve drops the copy; it stays for a
        // context whose data button points elsewhere.
        links: vec![ContentLink {
            label: "{anomaly_explore_label}".into(),
            url: "{anomaly_explore_url}".into(),
            show_when: None,
        }],
        chart: ChartSpec { enabled: false },
    }
}

/// The `prebuilt_*` family, `prebuilt_default`, `o2_default` and its prefix, and the retired names.
pub fn is_reserved_template_name(name: &str) -> bool {
    infra::table::templates::is_system_template_name(name)
}

/// Seed the read only `_meta` copy of the compiled default under `should_apply_prebuilt`.
pub(crate) async fn ensure_default_content_template(
    shipped_rev: u32,
    applied_rev: u32,
) -> Result<(), anyhow::Error> {
    ensure_compiled_row(
        DEFAULT_CONTENT_TEMPLATE_NAME,
        &compiled_default_content(),
        shipped_rev,
        applied_rev,
    )
    .await?;
    #[cfg(feature = "enterprise")]
    ensure_compiled_row(
        infra::table::templates::VULNERABILITIES_TEMPLATE_NAME,
        &o2_enterprise::enterprise::security::vuln::message(),
        shipped_rev,
        applied_rev,
    )
    .await?;
    Ok(())
}

async fn ensure_compiled_row(
    name: &str,
    spec: &ContentSpec,
    shipped_rev: u32,
    applied_rev: u32,
) -> Result<(), anyhow::Error> {
    let body = serde_json::to_string(spec)?;
    let mut template = Template {
        id: None,
        org_id: META_ORG_ID.to_string(),
        name: name.to_string(),
        is_default: false,
        template_type: TemplateType::Http,
        body: body.clone(),
        kind: TemplateKind::Content,
        applies_to: Vec::new(),
    };

    match db::alerts::templates::get(META_ORG_ID, name).await {
        Ok(existing) => {
            let drifted = existing.body != body || existing.template_type != TemplateType::Http;
            if super::super::templates::should_apply_prebuilt(shipped_rev, applied_rev, drifted)
                && drifted
            {
                template.id = existing.id;
                db::alerts::templates::set(template).await?;
                log::info!("[TEMPLATES] Updated system template '{name}' in {META_ORG_ID}");
            }
        }
        Err(TemplateError::NotFound) => {
            db::alerts::templates::set(template).await?;
            log::info!("[TEMPLATES] Created system template '{name}' in {META_ORG_ID}");
        }
        Err(e) => {
            log::error!(
                "[TEMPLATES] Error checking system template '{name}' in {META_ORG_ID}: {e}"
            );
        }
    }

    Ok(())
}

/// Names, order and values exactly; one changed field makes the list authored.
fn same_list(fields: &[ContentField], list: &[(&str, &str)]) -> bool {
    fields.len() == list.len()
        && fields.iter().zip(list).all(|(field, (label, value))| {
            field.label == *label && field.value == *value && field.show_when.is_none()
        })
}

#[cfg(test)]
mod tests {
    use NotificationKind::*;
    use config::meta::alerts::{level::AlertLevel, notification_kind::NotificationKind};

    use super::*;
    use crate::alerts::notifications::{
        examples::example_context, format::ChannelFormat, preview::synthetic_context,
        render::render, resolve::resolve_content,
    };

    #[test]
    fn compiled_default_parses_and_renders_everywhere() {
        let spec = compiled_default_content();
        let ctx = synthetic_context(None);
        // The terminal fallback can never be the thing that dead-ends a notification.
        for f in [
            ChannelFormat::Slack,
            ChannelFormat::TeamsAdaptiveCard,
            ChannelFormat::TeamsMessageCard,
            ChannelFormat::Email,
            ChannelFormat::Webhook,
            ChannelFormat::Discord,
            ChannelFormat::PagerDuty,
            ChannelFormat::Opsgenie,
            ChannelFormat::ServiceNow,
            ChannelFormat::Sns,
        ] {
            let content = resolve_content(&spec, &ctx, f.channel_family());
            assert!(render(f, &content, &ctx).is_ok(), "{f:?}");
        }
    }

    #[test]
    fn compiled_default_renders_for_every_severity_level() {
        let spec = compiled_default_content();
        for level in [
            None,
            Some(AlertLevel::Critical),
            Some(AlertLevel::Warning),
            Some(AlertLevel::Ok),
            Some(AlertLevel::NoData),
        ] {
            let ctx = synthetic_context(level);
            let content = resolve_content(&spec, &ctx, "webhook");
            assert!(
                render(ChannelFormat::Webhook, &content, &ctx).is_ok(),
                "{level:?}"
            );
        }
    }

    #[test]
    fn an_authored_score_field_stays_on_an_anomaly_and_the_default_drops_it() {
        let mut ctx = example_context(NotificationKind::Anomaly, false);
        ctx.context_attributes.retain(|(k, _)| k != "anomaly_score");
        ctx.context_attributes
            .push(("anomaly_score".into(), "0.91 vs 0.80".into()));
        let labels = |spec: &ContentSpec| -> Vec<String> {
            resolve_content(spec, &ctx, "slack")
                .fields
                .into_iter()
                .map(|(label, _)| label)
                .collect()
        };
        assert!(
            !labels(&compiled_default_content())
                .iter()
                .any(|i: &String| i == "Score")
        );
        let mut authored = compiled_default_content();
        authored.fields = vec![
            ContentField {
                label: "Score".into(),
                value: "{anomaly_score}".into(),
                show_when: None,
            },
            ContentField {
                label: "Expected".into(),
                value: "{expected_lower} to {expected_upper}".into(),
                show_when: None,
            },
        ];
        assert_eq!(labels(&authored), ["Score", "Expected"]);
        let mut edited = compiled_default_content();
        edited.fields.pop();
        assert!(
            labels(&edited).iter().any(|i: &String| i == "Score"),
            "an edited copy of the default is an authored list"
        );
    }

    #[test]
    fn an_anomaly_through_a_copy_of_the_main_default_gets_the_current_fields() {
        let ctx = example_context(NotificationKind::Anomaly, false);
        let labels = |spec: &ContentSpec| -> Vec<String> {
            resolve_content(spec, &ctx, "slack")
                .fields
                .into_iter()
                .map(|(label, _)| label)
                .collect()
        };
        let field = |(label, value): &(&str, &str)| ContentField {
            label: (*label).into(),
            value: (*value).into(),
            show_when: None,
        };
        let main_copy = ContentSpec {
            fields: MAIN_FIELDS.iter().map(field).collect(),
            ..compiled_default_content()
        };
        assert_eq!(labels(&main_copy), labels(&compiled_default_content()));
        assert!(labels(&main_copy).iter().any(|i: &String| i == "Expected"));
        let mut edited = main_copy.clone();
        edited.fields[0].value = "{alert_level}".into();
        assert!(
            labels(&edited).iter().any(|i: &String| i == "Score"),
            "one changed field makes the list authored"
        );
        let (_, default) = fields_for(&main_copy.fields, NotificationKind::Alert);
        assert!(!default, "another kind renders the copy as written");
    }

    /// o2-enterprise#3763: a saved copy of the default with the old "L-U" Expected field is
    /// still the default for every kind, so it renders "L to U" and keeps the kind selection.
    #[test]
    fn a_copy_of_the_pre_3763_default_renders_the_current_default() {
        assert_eq!(
            FIELDS[6], ANOMALY_FIELDS[0],
            "PRIOR_FIELDS swaps the Expected slot"
        );
        assert_eq!(
            PRIOR_FIELDS
                .iter()
                .zip(&FIELDS)
                .filter(|(prior, now)| prior != now)
                .count(),
            1
        );
        let field = |(label, value): &(&str, &str)| ContentField {
            label: (*label).into(),
            value: (*value).into(),
            show_when: None,
        };
        let prior_copy = ContentSpec {
            fields: PRIOR_FIELDS.iter().map(field).collect(),
            ..compiled_default_content()
        };
        for kind in [
            NotificationKind::Alert,
            NotificationKind::Anomaly,
            NotificationKind::Incident,
            NotificationKind::Synthetics,
            NotificationKind::OnCall,
            NotificationKind::Downtime,
        ] {
            let ctx = example_context(kind, false);
            let got = resolve_content(&prior_copy, &ctx, "slack").fields;
            let want = resolve_content(&compiled_default_content(), &ctx, "slack").fields;
            assert_eq!(got, want, "{kind:?}");
        }
        let ctx = example_context(NotificationKind::Anomaly, false);
        let fields = resolve_content(&prior_copy, &ctx, "slack").fields;
        let expected = fields.iter().find(|(label, _)| label == "Expected");
        assert_eq!(
            expected.map(|(_, value)| value.as_str()),
            Some("60.00 to 136.00")
        );
        assert!(!fields.iter().any(|(label, _)| label == "Score"));
    }

    #[test]
    fn each_kind_shows_only_its_own_fields_under_ten() {
        let labels = |kind: NotificationKind| -> Vec<String> {
            let ctx = example_context(kind, false);
            let content = resolve_content(&compiled_default_content(), &ctx, "slack");
            assert!(content.unknown_variables.is_empty(), "{kind:?}");
            content.fields.into_iter().map(|(label, _)| label).collect()
        };
        let want: [(NotificationKind, &[&str]); 6] = [
            (
                Alert,
                &["Level", "Event", "Stream", "Threshold", "Value", "Time"],
            ),
            (
                Incident,
                &["Level", "Event", "Stream", "Threshold", "Value", "Time"],
            ),
            (
                Anomaly,
                &[
                    "Level", "Event", "Stream", "Value", "Expected", "Change", "Started", "Time",
                ],
            ),
            (
                Synthetics,
                &[
                    "Event",
                    "Check",
                    "Target",
                    "Status",
                    "Locations",
                    "Environments",
                    "Error",
                    "Time",
                ],
            ),
            (Downtime, &["Event", "Window", "Muted", "Time"]),
            (OnCall, &["Level", "Event", "Team", "Reason", "Time"]),
        ];
        for (kind, fields) in want {
            assert_eq!(labels(kind), fields, "{kind:?}");
        }
    }

    #[test]
    fn the_default_and_the_retired_names_are_reserved() {
        for name in [
            "prebuilt_default",
            "o2_default",
            "o2_default_content",
            "o2_default_anomaly",
            "o2_default_x",
            "prebuilt_downtime",
            "prebuilt_downtime_email",
            "prebuilt_slack",
        ] {
            assert!(is_reserved_template_name(name), "{name}");
        }
        assert!(!is_reserved_template_name("user_o2_default_anomaly"));
        assert!(!is_reserved_template_name("o2_defaults"));
        assert!(!is_reserved_template_name("my_template"));
    }

    #[test]
    fn only_an_anomaly_with_a_separate_link_renders_the_explore_link() {
        let explore = |ctx: &crate::alerts::notifications::NotificationContext| {
            resolve_content(&compiled_default_content(), ctx, "slack")
                .links
                .into_iter()
                .filter(|l| l.role == crate::alerts::notifications::resolve::LinkRole::Authored)
                .map(|l| (l.label, l.url))
                .collect::<Vec<_>>()
        };
        // Only system links are appended; no authored link may appear.
        assert!(explore(&synthetic_context(Some(AlertLevel::Critical))).is_empty());
        for kind in [
            NotificationKind::Incident,
            NotificationKind::Synthetics,
            NotificationKind::Downtime,
            NotificationKind::OnCall,
        ] {
            assert!(
                explore(&example_context(kind, false)).is_empty(),
                "{kind:?}"
            );
        }
        // The explore link is the data button now, so its authored copy drops as a duplicate.
        let anomaly = example_context(NotificationKind::Anomaly, false);
        assert!(explore(&anomaly).is_empty());
        let links = resolve_content(&compiled_default_content(), &anomaly, "slack").links;
        assert_eq!(links[0].label, "View logs");
        assert!(links[0].url.contains("/web/logs?"));

        let mut own = anomaly.clone();
        own.alert_url = "https://o2.acme.com/web/alerts/detail/a1b2c3".into();
        let links = explore(&own);
        assert_eq!(links.len(), 1, "a custom alert_url keeps the explore link");
        assert_eq!(links[0].0, "View logs");

        for (k, v) in own.context_attributes.iter_mut() {
            if k.starts_with("anomaly_explore_") {
                v.clear();
            }
        }
        assert!(explore(&own).is_empty());
    }

    #[test]
    fn an_alert_link_with_a_blank_common_variable_is_kept_as_before() {
        let mut ctx = synthetic_context(Some(AlertLevel::Critical));
        ctx.alert_description = String::new();
        let spec = ContentSpec {
            links: vec![ContentLink {
                label: "Docs".into(),
                url: "{alert_description}".into(),
                show_when: None,
            }],
            ..compiled_default_content()
        };
        let links = resolve_content(&spec, &ctx, "slack").links;
        assert!(links.iter().any(|l| l.label == "Docs"));
    }
}
