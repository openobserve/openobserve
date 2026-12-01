// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use config::meta::{
    alerts::{
        content_spec::ContentSpec, incident_workflows::render_template,
        incidents::ActivitySnapshot, notification_kind::NotificationKind,
        recovery::transitions::Phase,
    },
    destinations::{DestinationType, Template, TemplateKind},
};
use infra::table::{entity::alert_incidents::Model, incident_recovery_checks};

use crate::alerts::notifications::{
    NotificationContext,
    notify::{self, INCIDENT_WORKFLOW_TEMPLATE, Resolved},
};

pub(super) async fn prepare(
    incident: &Model,
    snapshot: &ActivitySnapshot,
    destination: &str,
    template: &str,
    key: &str,
) -> anyhow::Result<(Resolved, NotificationContext)> {
    let title = incident.title.as_deref().unwrap_or(&incident.id);
    let cfg = config::get_config();
    let link = super::super::incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        &incident.org_id,
        &incident.id,
    );
    let message = render_template(
        template,
        [title, &snapshot.severity, &link, status_line(incident)],
    )
    .map_err(anyhow::Error::msg)?;
    let body = serde_json::to_string(&ContentSpec {
        title: "{alert_name}".to_owned(),
        body: "{alert_description}".to_owned(),
        ..Default::default()
    })?;
    let ctx = NotificationContext {
        org_name: incident.org_id.clone(),
        kind: NotificationKind::Incident,
        incident_id: incident.id.clone(),
        alert_name: title.to_owned(),
        alert_description: message,
        alert_priority: snapshot.severity.clone(),
        alert_detail_url: link,
        episode_id: Some(key.to_owned()),
        ..Default::default()
    };
    let explicit = Template {
        org_id: incident.org_id.clone(),
        name: INCIDENT_WORKFLOW_TEMPLATE.to_owned(),
        kind: TemplateKind::Content,
        body,
        ..Default::default()
    };
    let mut resolved =
        notify::resolve(&incident.org_id, destination, &[explicit], ctx.kind).await?;
    if let DestinationType::Http(endpoint) = &mut resolved.destination_type {
        let headers = endpoint.headers.get_or_insert_with(Default::default);
        headers.retain(|name, _| !name.trim().eq_ignore_ascii_case("idempotency-key"));
        headers.insert("Idempotency-Key".to_owned(), key.to_owned());
    }
    Ok((resolved, ctx))
}

fn status_line(incident: &Model) -> &'static str {
    match incident_recovery_checks::phase(incident) {
        Phase::MergedAway => "Merged",
        Phase::Resolved => "Resolved",
        Phase::Mitigated => "Mitigated",
        Phase::Open if incident.not_recovering_at.is_some() => "Not recovering",
        Phase::Open if incident.fix_applied_at.is_some() => "Fix applied",
        Phase::Open if incident.status == "acknowledged" => "Acknowledged",
        Phase::Open => "Open",
    }
}
