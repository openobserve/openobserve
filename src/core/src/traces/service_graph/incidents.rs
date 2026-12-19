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

use config::meta::{feature::Feature, stream::StreamType};
use o2_enterprise::enterprise::alerts::{
    incident_links::view::Listed,
    incident_map::reads::{
        Allowed, Anchored, Budget, FIRING_LABEL_SETS_MAX, IncidentLabels, ReadScope, Reader, Rows,
        STREAMS_IN_FLIGHT, Windows,
    },
    incident_membership::evidence::GroupFields,
};
use tokio::sync::Semaphore;

use super::v4::read::M_HOST_LOAD;
use crate::alerts::incident_links::read_anchors;

pub(super) struct Viewer<'a> {
    pub org: &'a str,
    pub user_id: &'a str,
}

/// Reads what anchors the incidents; the read of a failed or unlicensed source is skipped with
/// a note.
pub(super) async fn read_live(
    viewer: &Viewer<'_>,
    (listed, subject, may_get): (&Listed, Option<&str>, bool),
    (trace_streams, window): (&[String], (i64, i64)),
) -> Anchored {
    let budget = Budget::default();
    let limiter = Semaphore::new(STREAMS_IN_FLIGHT);
    let rows = Rows::default();
    let scope = ReadScope {
        org: viewer.org,
        trace_streams,
        windows: Windows::of(window),
        allowed: allowed_reads(viewer).await,
        budget: &budget,
        limiter: &limiter,
        rows: &rows,
        subject,
        reader: Reader::Request,
    };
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
