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

//! The reads of the incident part of a topology response: what the viewer may read, and the
//! reads that anchor the incidents.

use std::{collections::HashSet, sync::Arc};

use config::meta::{feature::Feature, service_graph::ServiceGraphData, stream::StreamType};
use o2_enterprise::enterprise::alerts::{
    incident_links::view::Listed,
    incident_map::{
        layer::AroundFacts,
        reads::{
            Allowed, Anchored, FIRING_LABEL_SETS_MAX, IncidentLabels, ReadScope, Reader, Shared,
            Windows,
        },
        stages::{Context, Settled, drawn_services},
    },
    incident_membership::evidence::GroupFields,
};

use super::v4::read::M_HOST_LOAD;
use crate::alerts::incident_links::{read_anchors, read_around};

pub(super) struct Viewer<'a> {
    pub org: &'a str,
    pub user_id: &'a str,
}

/// What the request's two read steps read under: the viewer's allowances, then the budget, limiter
/// and row allowances they spend together.
pub(super) struct Reads {
    pub allowed: Allowed,
    pub shared: Shared,
}

impl Reads {
    pub async fn of(viewer: &Viewer<'_>) -> Self {
        Self {
            allowed: allowed_reads(viewer).await,
            shared: Shared::default(),
        }
    }

    fn scope<'a>(
        &'a self,
        viewer: &'a Viewer<'a>,
        (trace_streams, window): (&'a [String], (i64, i64)),
        subject: Option<&'a str>,
    ) -> ReadScope<'a> {
        ReadScope {
            org: viewer.org,
            trace_streams,
            windows: Windows::of(window),
            allowed: self.allowed,
            budget: &self.shared.budget,
            limiter: &self.shared.limiter,
            rows: &self.shared.rows,
            subject,
            reader: Reader::Request,
        }
    }
}

/// Reads what anchors the incidents; the read of a failed or unlicensed source is skipped with
/// a note.
pub(super) async fn read_live(
    viewer: &Viewer<'_>,
    (listed, subject, may_get): (&Listed, Option<&str>, bool),
    (trace_streams, window): (&[String], (i64, i64)),
    reads: &Reads,
) -> Anchored {
    let scope = reads.scope(viewer, (trace_streams, window), subject);
    let labels: Vec<IncidentLabels> = listed
        .rows
        .iter()
        .map(|row| IncidentLabels {
            id: &row.id,
            group_values: &row.group_values,
        })
        .collect();
    let groups = crate::db::system_settings::get_semantic_field_groups(viewer.org).await;
    let fields = Arc::new(GroupFields::new(&groups));
    let owned_subject = subject.map(str::to_string);
    let health = scope.windows.health;
    let firings = move |ids: Vec<String>| async move {
        let read = infra::table::alert_incidents::firing_labels(
            &ids,
            owned_subject.as_deref(),
            health,
            FIRING_LABEL_SETS_MAX,
        );
        read.await.map_err(|e| e.to_string())
    };
    read_anchors(&scope, &labels, (may_get, &fields), firings).await
}

/// Reads the hosts of the response graph's services, at most `max` of them; stage 5.
pub(super) async fn read_drawn(
    viewer: &Viewer<'_>,
    (ctx, settled, data): (&Context, &Settled, &ServiceGraphData),
    (trace_streams, window): (&[String], (i64, i64)),
    (max, reads): (usize, &Reads),
) -> AroundFacts {
    let drawn = drawn_services(ctx, settled, data, max);
    let scope = reads.scope(viewer, (trace_streams, window), ctx.subject.as_deref());
    read_around(&scope, &drawn, &ctx.anchored.facts.hosts_asked).await
}

async fn allowed_reads(viewer: &Viewer<'_>) -> Allowed {
    let licensed =
        |features: &[Feature]| o2_enterprise::enterprise::license::check_features(features);
    Allowed {
        traces: licensed(&[Feature::Traces]),
        host_metrics: licensed(&[Feature::Metrics, Feature::HostMonitoring])
            && host_load_readable(viewer).await,
    }
}

async fn host_load_readable(viewer: &Viewer<'_>) -> bool {
    let checker = crate::authz::active_checker();
    let wanted = HashSet::from([(StreamType::Metrics, M_HOST_LOAD.to_string())]);
    let readable = crate::authz::list::readable_streams(
        checker.as_ref(),
        crate::authz::list::SITE_SERVICE_GRAPH,
        viewer.user_id,
        viewer.org,
        wanted.clone(),
        &crate::authz::list::Scope::every(),
    )
    .await;
    match readable {
        Ok(None) => true,
        Ok(Some(streams)) => streams.is_subset(&wanted) && !streams.is_empty(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::alerts::incident_map::reads::Windows;

    use super::*;

    #[test]
    fn the_two_read_steps_of_one_request_spend_one_budget_limiter_and_row_allowance() {
        let reads = Reads {
            allowed: Allowed {
                traces: true,
                host_metrics: true,
            },
            shared: Shared::default(),
        };
        let viewer = Viewer {
            org: "acme",
            user_id: "u",
        };
        let streams = vec!["default".to_string()];
        let step = |subject| reads.scope(&viewer, (&streams, (0, 1_000_000)), subject);
        let (anchors, around) = (step(Some("i1")), step(None));
        assert!(anchors.budget.take(16 * 1024 * 1024));
        assert!(!around.budget.take(1) && around.budget.is_spent());
        assert!(std::ptr::eq(anchors.limiter, around.limiter));
        assert!(std::ptr::eq(anchors.rows, around.rows));
        assert_eq!(around.windows, Windows::of((0, 1_000_000)));
    }
}
