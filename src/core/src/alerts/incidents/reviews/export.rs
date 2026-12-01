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

use std::{cmp::Reverse, fmt::Write};

#[cfg(feature = "enterprise")]
use chromiumoxide::{
    browser::Browser,
    cdp::browser_protocol::{network::EmulateNetworkConditionsParams, page::PrintToPdfParams},
};
use config::meta::alerts::reviews::{
    CauseTrust, EvidenceItem, PublishedActionItem, PublishedBody, PublishedCause, Review,
    ReviewExportQuery, ReviewFormat, ReviewTimelineEntry, ReviewVariant, utc_time,
};
#[cfg(feature = "enterprise")]
use futures::StreamExt;

use super::{Error, facts::cause_sentence, filter_review_for_viewer, get};
use crate::alerts::notifications::render::markdown::markdown_to_html;

const PRINT_CSS: &str = "
@page { margin: 18mm; }
body { color: #17202a; font: 11pt system-ui, sans-serif; line-height: 1.5; margin: 1.5em auto; max-width: 48em; }
h1, h2, h3 { break-after: avoid; }
pre { overflow-wrap: anywhere; white-space: pre-wrap; }
@media print { body { margin: 0; max-width: none; } }
";

pub struct ReviewExport {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
    pub extension: &'static str,
}

pub async fn export(
    org: &str,
    incident: &str,
    principal: &str,
    query: &ReviewExportQuery,
) -> Result<ReviewExport, Error> {
    let mut review = get(org, incident).await?;
    if query.variant == ReviewVariant::Engineering {
        filter_review_for_viewer(org, principal, &mut review).await;
    }
    let (mut body, draft) = projection(review);
    if draft {
        let (items, omitted) = super::super::action_items::review_projection(
            infra::db::get_orm_client_rw().await,
            org,
            incident,
        )
        .await?;
        body.action_items = items;
        body.action_items_omitted = omitted;
    }
    let markdown = render_markdown(&body, draft, query.variant);
    let (bytes, content_type, extension) = match query.format {
        ReviewFormat::Md => (markdown.into_bytes(), "text/markdown; charset=utf-8", "md"),
        ReviewFormat::Html => (
            render_html(&markdown).into_bytes(),
            "text/html; charset=utf-8",
            "html",
        ),
        ReviewFormat::Pdf => (
            render_pdf(&render_html(&markdown)).await?,
            "application/pdf",
            "pdf",
        ),
    };
    Ok(ReviewExport {
        bytes,
        content_type,
        extension,
    })
}

#[cfg(feature = "enterprise")]
pub(in crate::alerts::incidents) fn leadership_markdown(body: &PublishedBody) -> String {
    render_markdown(body, false, ReviewVariant::Leadership)
}

#[cfg(feature = "enterprise")]
pub(in crate::alerts::incidents) async fn leadership_attachment(
    markdown: &str,
) -> (String, ReviewExport) {
    let html = render_html(markdown);
    let attachment = match render_pdf(&html).await {
        Ok(bytes) => ReviewExport {
            bytes,
            content_type: "application/pdf",
            extension: "pdf",
        },
        Err(_) => ReviewExport {
            bytes: markdown.as_bytes().to_vec(),
            content_type: "text/markdown",
            extension: "md",
        },
    };
    (html, attachment)
}

fn projection(review: Review) -> (PublishedBody, bool) {
    if let Some(body) = review.published_body {
        return (body, false);
    }
    let cause = PublishedCause {
        sentence: cause_sentence(&review.sections.trigger).to_owned(),
        trust: CauseTrust::Unconfirmed,
    };
    (
        PublishedBody {
            version: review.version,
            title: review.title,
            body: review.body,
            leadership_summary: review.leadership_summary,
            customer_statement: review.customer_statement,
            sections: review.sections,
            timeline: review.timeline,
            cause,
            action_items: Vec::new(),
            action_items_omitted: 0,
            evidence_snapshot: review.evidence_snapshot.unwrap_or_default(),
        },
        true,
    )
}

fn render_markdown(body: &PublishedBody, draft: bool, variant: ReviewVariant) -> String {
    let title = match variant {
        ReviewVariant::Leadership => "Incident review",
        ReviewVariant::Engineering => headline(&body.title),
    };
    let mut output = format!("# {title}\n\n");
    if draft {
        output.push_str("**Draft**\n\n");
    }
    write_section(&mut output, "Leadership summary", &body.leadership_summary);
    let trust = match body.cause.trust {
        CauseTrust::Reviewed => "Reviewed",
        CauseTrust::Unconfirmed => "Unconfirmed",
    };
    match variant {
        ReviewVariant::Leadership => {
            write_section(
                &mut output,
                "Impact",
                &leadership_impact(&body.sections.impact),
            );
            let sentence = cause_sentence(&body.cause.sentence);
            if !sentence.is_empty() {
                write_section(
                    &mut output,
                    "Trigger and cause",
                    &format!("{sentence}\n\n*{trust}*"),
                );
            }
            if let Some(statement) = &body.customer_statement {
                write_section(&mut output, "Customer statement", statement);
            }
            write_action_items(&mut output, &body.action_items, body.action_items_omitted);
            remove_evidence_terms(&mut output, &body.evidence_snapshot);
        }
        ReviewVariant::Engineering => {
            write_section(&mut output, "Impact", &body.sections.impact);
            write_timeline(&mut output, &body.timeline);
            let trigger = &body.sections.trigger;
            if draft {
                write_section(&mut output, "Trigger and cause", trigger);
            } else {
                let sentence = if trigger.trim().is_empty() {
                    &body.cause.sentence
                } else {
                    trigger
                };
                write_section(
                    &mut output,
                    "Trigger and cause",
                    &format!("{sentence}\n\n*{trust}*"),
                );
            }
            write_engineering(&mut output, body);
            write_action_items(&mut output, &body.action_items, body.action_items_omitted);
        }
    }
    output
}

fn leadership_impact(impact: &str) -> String {
    impact
        .lines()
        .filter(|line| {
            !line.starts_with("open to record:") && !line.starts_with("open to verified:")
        })
        .map(|line| {
            line.split_once(" · pass window ")
                .map_or(line, |(duration, _)| duration)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn remove_evidence_terms(output: &mut String, evidence: &[EvidenceItem]) {
    let mut terms: Vec<_> = evidence
        .iter()
        .flat_map(|item| {
            item.query
                .as_deref()
                .into_iter()
                .flat_map(str::lines)
                .chain(item.streams.iter().map(String::as_str))
        })
        .map(str::trim)
        .filter(|term| !term.is_empty())
        .collect();
    terms.sort_unstable_by_key(|term| (Reverse(term.len()), *term));
    terms.dedup();
    for term in terms {
        if output.contains(term) {
            *output = output.replace(term, "…");
        }
    }
}

fn write_engineering(output: &mut String, body: &PublishedBody) {
    let sections = &body.sections;
    write_section(output, "Report", &body.body);
    write_bullets(output, "Contributing factors", &sections.contributing);
    write_bullets(output, "Ruled out", &sections.ruled_out);
    write_section(output, "What went well", &sections.went_well);
    write_section(output, "What was hard", &sections.hard);
    write_section(output, "Open questions", &sections.open_questions);
    if let Some(addendum) = &sections.addendum {
        write_section(output, "Addendum", addendum);
    }
    if let Some(statement) = &body.customer_statement {
        write_section(output, "Customer statement", statement);
    }
    write_evidence(output, &body.evidence_snapshot);
}

fn write_section(output: &mut String, heading: &str, content: &str) {
    if !content.trim().is_empty() {
        let _ = writeln!(output, "## {heading}\n\n{}\n", content.trim());
    }
}

fn write_bullets(output: &mut String, heading: &str, entries: &[String]) {
    if entries.is_empty() {
        return;
    }
    let _ = writeln!(output, "## {heading}\n");
    for entry in entries {
        let _ = writeln!(output, "- {}", entry.trim().replace('\n', "\n  "));
    }
    output.push('\n');
}

fn write_timeline(output: &mut String, timeline: &[ReviewTimelineEntry]) {
    if timeline.is_empty() {
        return;
    }
    output.push_str("## Timeline\n\n");
    for entry in timeline {
        let text = entry.text.trim().replace('\n', "\n  ");
        let _ = writeln!(output, "- **{}** · {text}", utc_time(entry.at));
    }
    output.push('\n');
}

fn write_action_items(output: &mut String, items: &[PublishedActionItem], omitted: usize) {
    if items.is_empty() && omitted == 0 {
        return;
    }
    output.push_str("## Action items\n\n");
    for item in items {
        let _ = write!(output, "- {} · {}", headline(&item.title), item.state);
        if let Some(owner) = &item.owner {
            let _ = write!(output, " · {owner}");
        }
        if let Some(due) = item.due_at {
            let _ = write!(output, " · Due {}", utc_time(due));
        }
        output.push('\n');
    }
    if omitted > 0 {
        let _ = writeln!(output, "\nAdditional action items omitted: {omitted}");
    }
    output.push('\n');
}

fn write_evidence(output: &mut String, items: &[EvidenceItem]) {
    if items.is_empty() {
        return;
    }
    output.push_str("## Evidence\n\n");
    for item in items {
        let _ = writeln!(output, "### {}\n", headline(&item.id));
        if let Some(redacted) = &item.redacted {
            let _ = writeln!(
                output,
                "Redacted by {} · {}\n",
                redacted.by, redacted.reason
            );
            continue;
        }
        let _ = writeln!(
            output,
            "{} to {}\n",
            utc_time(item.start_us),
            utc_time(item.end_us)
        );
        if !item.streams.is_empty() {
            let _ = writeln!(output, "Streams: {}\n", item.streams.join(", "));
        }
        if let Some(query) = &item.query {
            if query == "Query hidden" {
                output.push_str("Query hidden\n\n");
            } else {
                for line in query.lines() {
                    let _ = writeln!(output, "    {line}");
                }
                output.push('\n');
            }
        }
        if let Some(summary) = &item.result_summary {
            let _ = writeln!(output, "    {summary}\n");
        }
        if let Some(duration) = item.duration_ms {
            let _ = writeln!(output, "Duration: {duration} ms\n");
        }
    }
}

fn headline(text: &str) -> &str {
    text.trim().lines().next().unwrap_or_default()
}

fn render_html(markdown: &str) -> String {
    let body = markdown_to_html(markdown);
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
         <meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; \
         style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">\
         <title>Incident review</title><style>{PRINT_CSS}</style></head><body>\
         <main>{body}</main></body></html>"
    )
}

#[cfg(feature = "enterprise")]
async fn render_pdf(html: &str) -> Result<Vec<u8>, Error> {
    if config::get_config().chrome.chrome_path.is_empty() {
        return Err(pdf_unavailable());
    }
    let options = config::get_chrome_launch_options()
        .await
        .as_ref()
        .ok_or_else(pdf_unavailable)?;
    let _permit = config::chrome_semaphore()
        .acquire()
        .await
        .map_err(|_| pdf_unavailable())?;
    let (mut browser, mut handler) = Browser::launch(options.clone()).await.map_err(|error| {
        log::warn!("[incidents] Could not launch the review PDF renderer: {error}");
        pdf_unavailable()
    })?;
    let handler_task = tokio::spawn(async move { while let Some(Ok(_)) = handler.next().await {} });
    let result = print_pdf(&browser, html).await;
    if browser.close().await.is_err() {
        let _ = browser.kill().await;
    }
    let _ = browser.wait().await;
    handler_task.abort();
    result.map_err(|error| {
        log::warn!("[incidents] Could not print the review PDF: {error}");
        pdf_unavailable()
    })
}

#[cfg(feature = "enterprise")]
async fn print_pdf(browser: &Browser, html: &str) -> chromiumoxide::error::Result<Vec<u8>> {
    let page = browser.new_page("about:blank").await?;
    page.execute(EmulateNetworkConditionsParams::new(true, 0.0, -1.0, -1.0))
        .await?;
    page.set_content(html).await?;
    page.pdf(PrintToPdfParams {
        prefer_css_page_size: Some(true),
        ..Default::default()
    })
    .await
}

#[cfg(not(feature = "enterprise"))]
async fn render_pdf(_html: &str) -> Result<Vec<u8>, Error> {
    Err(pdf_unavailable())
}

fn pdf_unavailable() -> Error {
    Error::Unavailable("PDF is unavailable. Use markdown export.".into())
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::reviews::ReviewSections;
    use infra::table::entity::incident_reviews::Model;

    use super::*;

    fn body() -> PublishedBody {
        PublishedBody {
            version: 1,
            title: "Frozen title".into(),
            body: "Frozen report".into(),
            leadership_summary: "Frozen summary".into(),
            customer_statement: None,
            sections: ReviewSections {
                impact: "Frozen impact".into(),
                ..Default::default()
            },
            timeline: vec![ReviewTimelineEntry {
                at: 1,
                kind: "recovery_verified".into(),
                text: "Recovery held\nCheck details".into(),
                evidence_ref: None,
                source_event: None,
            }],
            cause: PublishedCause {
                sentence: "Cache saturated".into(),
                trust: CauseTrust::Unconfirmed,
            },
            action_items: Vec::new(),
            action_items_omitted: 0,
            evidence_snapshot: vec![EvidenceItem {
                id: "E1".into(),
                query: Some("SELECT * FROM restricted_stream".into()),
                streams: vec!["restricted_stream".into()],
                start_us: 1,
                end_us: 2,
                result_summary: None,
                duration_ms: None,
                stream_type: None,
                query_language: None,
                redacted: None,
            }],
        }
    }

    #[test]
    fn leadership_impact_omits_engineering_measurements() {
        let impact = "Time to mitigate: 27m 30s\nopen to record: 1m 50s\nopen to verified: 20m 20s\nImpact 26m · pass window 1m 30s";
        assert_eq!(
            leadership_impact(impact),
            "Time to mitigate: 27m 30s\nImpact 26m"
        );
    }

    #[test]
    fn leadership_omits_uncited_engineering_content() {
        let mut body = body();
        body.title = "title_only_stream".into();
        body.body = "SELECT * FROM uncited_body_stream".into();
        body.timeline[0].text = "Recovery held in uncited_timeline_stream".into();
        body.sections.trigger = "Investigate uncited_trigger_stream.".into();
        body.cause.sentence = "Cache saturated. Inspect uncited_cause_stream.".into();
        body.customer_statement = Some("Service has recovered.".into());
        body.evidence_snapshot.clear();
        for draft in [true, false] {
            let rendered = render_markdown(&body, draft, ReviewVariant::Leadership);
            for safe in [
                "Frozen summary",
                "Frozen impact",
                "Cache saturated.",
                "Service has recovered.",
            ] {
                assert!(rendered.contains(safe));
            }
            assert!(!rendered.contains("_stream"));
            assert!(!rendered.contains("SELECT"));
        }
    }

    #[test]
    fn engineering_renders_hidden_evidence_without_the_query_or_stream() {
        let mut body = body();
        let visible = render_markdown(&body, true, ReviewVariant::Engineering);
        assert!(visible.contains("SELECT * FROM restricted_stream"));
        body.evidence_snapshot[0].hide_query();
        let rendered = render_markdown(&body, true, ReviewVariant::Engineering);
        assert!(rendered.contains("Query hidden"));
        assert!(rendered.contains("**Draft**"));
        assert!(!rendered.contains("restricted_stream"));
    }

    #[test]
    fn exports_keep_the_frozen_body_during_a_revision() {
        let row = Model {
            state: "in_review".into(),
            version: 2,
            title: "Revision title".into(),
            leadership_summary: "Revision summary".into(),
            sections: "{}".into(),
            timeline: "[]".into(),
            ai_sections: "[]".into(),
            approvers: "[]".into(),
            recipients: "[]".into(),
            published_body: Some(serde_json::to_string(&body()).unwrap()),
            ..Default::default()
        };
        let review = super::super::review_from_row(&row).unwrap();
        let (body, draft) = projection(review);
        let rendered = render_markdown(&body, draft, ReviewVariant::Leadership);
        assert!(rendered.contains("Incident review"));
        assert!(!rendered.contains("Frozen title"));
        assert!(rendered.contains("Frozen summary"));
        assert!(!rendered.contains("Revision"));
        assert!(!rendered.contains("**Draft**"));
    }

    #[test]
    fn html_escapes_scripts_and_sets_an_offline_resource_policy() {
        let rendered = render_html("<script>alert(1)</script>");
        assert!(rendered.contains("&lt;script&gt;"));
        assert!(!rendered.contains("<script>"));
        assert!(rendered.contains("default-src 'none'"));
    }
}
