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

use std::{collections::HashSet, future::Future, sync::Arc};

use config::meta::{feature::Feature, service_graph::ServiceGraphData, stream::StreamType};
use o2_enterprise::enterprise::alerts::{
    incident_links::view::Listed,
    incident_map::{
        fabric_reads::FABRIC_STREAMS,
        flows::FLOW_STREAM,
        kube::{KUBE_PRESENCE_STREAM, KUBE_STREAMS},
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

/// The viewer's allowances, and the budget, limiter and row allowances both read steps share.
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
            opened_at: row.first_alert_at,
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

/// Stage 5 for at most `max` of the response graph's services, the incidents' first.
pub(super) async fn read_drawn(
    viewer: &Viewer<'_>,
    (ctx, settled, data): (&Context, &Settled, &ServiceGraphData),
    (trace_streams, window): (&[String], (i64, i64)),
    (max, reads): (usize, &Reads),
) -> AroundFacts {
    let drawn = drawn_services(ctx, settled, data, max);
    let scope = reads.scope(viewer, (trace_streams, window), ctx.subject.as_deref());
    read_around(&scope, &drawn, (&ctx.anchored.facts, &settled.proof)).await
}

async fn allowed_reads(viewer: &Viewer<'_>) -> Allowed {
    let licensed =
        |features: &[Feature]| o2_enterprise::enterprise::license::check_features(features);
    Allowed {
        traces: licensed(&[Feature::Traces]),
        host_metrics: licensed(&[Feature::Metrics, Feature::HostMonitoring])
            && host_load_readable(viewer).await,
        kubernetes: stream_reads_allowed(
            licensed(&[Feature::Metrics, Feature::KubernetesMonitoring]),
            metrics_readable(viewer, KUBE_STREAMS),
            infra::schema::exists(viewer.org, StreamType::Metrics, KUBE_PRESENCE_STREAM),
        )
        .await,
        flows: stream_reads_allowed(
            licensed(&[Feature::Metrics, Feature::KubernetesMonitoring]),
            metrics_readable(viewer, &[FLOW_STREAM]),
            infra::schema::exists(viewer.org, StreamType::Metrics, FLOW_STREAM),
        )
        .await,
        fabric: stream_reads_allowed(
            licensed(&[Feature::Metrics]),
            metrics_readable(viewer, &FABRIC_STREAMS),
            fabric_streams_exist(viewer.org),
        )
        .await,
    }
}

/// The cheap guards first: the stream lookup runs only for a licensed, permitted viewer.
async fn stream_reads_allowed(
    licensed: bool,
    readable: impl Future<Output = bool>,
    present: impl Future<Output = bool>,
) -> bool {
    licensed && readable.await && present.await
}

async fn fabric_streams_exist(org: &str) -> bool {
    for stream in FABRIC_STREAMS {
        if !infra::schema::exists(org, StreamType::Metrics, stream).await {
            return false;
        }
    }
    true
}

async fn host_load_readable(viewer: &Viewer<'_>) -> bool {
    metrics_readable(viewer, &[M_HOST_LOAD]).await
}

/// Whether the viewer can read every one of these metric streams.
async fn metrics_readable(viewer: &Viewer<'_>, names: &[&str]) -> bool {
    let checker = crate::authz::active_checker();
    let wanted: HashSet<_> = names
        .iter()
        .map(|name| (StreamType::Metrics, name.to_string()))
        .collect();
    let readable = crate::authz::list::readable_streams(
        checker.as_ref(),
        crate::authz::list::SITE_SERVICE_GRAPH,
        viewer.user_id,
        viewer.org,
        wanted.clone(),
        &crate::authz::list::Scope::every(),
    )
    .await;
    all_readable(readable, &wanted)
}

/// `None` means RBAC lets the viewer read every stream; an outage reads none.
fn all_readable<E>(
    readable: Result<Option<crate::authz::list::StreamSet>, E>,
    wanted: &crate::authz::list::StreamSet,
) -> bool {
    match readable {
        Ok(None) => true,
        Ok(Some(streams)) => !streams.is_empty() && streams == *wanted,
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn streams(names: &[&str]) -> crate::authz::list::StreamSet {
        let named = names.iter();
        named
            .map(|n| (StreamType::Metrics, n.to_string()))
            .collect()
    }

    #[test]
    fn a_viewer_reads_a_set_of_streams_only_when_every_one_is_readable() {
        let wanted = streams(&["kube_pod_info", "kube_node_info"]);
        let answer = |some: Option<&[&str]>| Ok::<_, ()>(some.map(streams));
        assert!(all_readable(answer(None), &wanted));
        assert!(all_readable(
            answer(Some(&["kube_pod_info", "kube_node_info"])),
            &wanted
        ));
        assert!(!all_readable(answer(Some(&["kube_pod_info"])), &wanted));
        assert!(!all_readable(answer(Some(&[])), &wanted));
        assert!(!all_readable(Err::<Option<_>, _>(()), &wanted));
        let one = streams(&[M_HOST_LOAD]);
        assert!(all_readable(answer(Some(&[M_HOST_LOAD])), &one));
    }

    #[test]
    fn the_two_read_steps_of_one_request_spend_one_budget_limiter_and_row_allowance() {
        let reads = Reads {
            allowed: Allowed {
                traces: true,
                host_metrics: true,
                kubernetes: false,
                flows: false,
                fabric: false,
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

    #[cfg(feature = "test-utils")]
    #[tokio::test]
    async fn a_viewer_who_cannot_read_both_port_state_streams_gets_no_fabric_reads() {
        use crate::authz::{TypedStream, list::ListMode};

        let checker = crate::authz::fake_checker();
        let user = "fabric-reader@example.com";
        checker.set_list_mode(user, ListMode::On);
        let viewer = Viewer {
            org: "acme",
            user_id: user,
        };
        let grant = |name: &str| {
            checker.grant_read(
                user,
                &TypedStream {
                    org_id: "acme".to_string(),
                    stream_type: StreamType::Metrics,
                    name: name.to_string(),
                },
            );
        };
        grant(FABRIC_STREAMS[0]);
        assert!(!metrics_readable(&viewer, &FABRIC_STREAMS).await);
        grant(FABRIC_STREAMS[1]);
        assert!(metrics_readable(&viewer, &FABRIC_STREAMS).await);
    }

    #[tokio::test]
    async fn the_stream_lookup_runs_only_after_the_licence_and_the_stream_permission() {
        use std::cell::Cell;
        let (readable_asked, present_asked) = (Cell::new(false), Cell::new(false));
        let readable = |answer: bool| {
            let asked = &readable_asked;
            async move {
                asked.set(true);
                answer
            }
        };
        let present = |answer: bool| {
            let asked = &present_asked;
            async move {
                asked.set(true);
                answer
            }
        };
        assert!(!stream_reads_allowed(false, readable(true), present(true)).await);
        assert!(!readable_asked.get() && !present_asked.get());
        assert!(!stream_reads_allowed(true, readable(false), present(true)).await);
        assert!(readable_asked.get() && !present_asked.get());
        assert!(!stream_reads_allowed(true, readable(true), present(false)).await);
        assert!(present_asked.get());
        assert!(stream_reads_allowed(true, readable(true), present(true)).await);
    }
}
