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

#![cfg(feature = "enterprise")]

mod ai_memory;
mod ai_toolsets;
mod alert_acks;
mod alert_composites;
mod alert_states;
mod alerts;
mod anomaly_detection;
mod cipher_keys;
mod compactor_manual_jobs;
mod dashboards;
mod destinations;
mod distinct_values;
mod domain_management;
mod downtimes;
mod enrichment_table;
mod eval_annotation_queues;
mod eval_datasets;
mod eval_experiments;
mod eval_jobs;
mod eval_playground_snapshots;
mod eval_providers;
mod eval_score_configs;
mod eval_scorers;
mod folders;
mod incidents;
mod kv;
mod meta;
mod oncall;
mod org_ingestion_token;
mod org_user;
mod organization;
mod pipelines;
mod public_dashboards;
mod ratelimit;
mod re_pattern;
mod reports;
mod rum_analytics;
mod scheduler;
mod schemas;
mod search_job;
mod service_streams;
mod short_urls;
mod sso;
mod status_pages;
mod synthetics;
mod synthetics_locations;
mod synthetics_probe_tokens;
mod synthetics_variables;
mod system_settings;
mod templates;
mod user;

use std::time::{Duration, Instant};

use config::cluster::{LOCAL_NODE, is_offline};
use infra::db::nats::JetStreamRetry;
use o2_enterprise::enterprise::super_cluster::queue::{
    AlertsQueue, DashboardsQueue, DestinationsQueue, EvalAnnotationQueuesQueue, EvalDatasetsQueue,
    EvalExperimentsQueue, EvalJobsQueue, EvalPlaygroundSnapshotsQueue, EvalProvidersQueue,
    EvalScoreConfigsQueue, EvalScorersQueue, FoldersQueue, Message, MessageType, MetaQueue,
    OrgUsersQueue, PipelinesQueue, SchedulerQueue, SchemasQueue, SearchJobsQueue, StatusPagesQueue,
    SuperClusterQueueTrait, SyntheticsQueue, TemplatesQueue,
};

// `subscribe` returns only on failure; one that lasted this long had bound and consumed first.
const SUBSCRIBED_AFTER: Duration = Duration::from_secs(30);

fn parse_eval_key(
    key: &str,
    module: &str,
    invalid_message: &str,
) -> infra::errors::Result<(String, String)> {
    let mut columns = key.split('/');
    match (
        columns.next(),
        columns.next(),
        columns.next(),
        columns.next(),
        columns.next(),
        columns.next(),
    ) {
        (Some(_), Some("eval"), Some(key_module), Some(org_id), Some(entity_id), None)
            if key_module == module && !org_id.is_empty() && !entity_id.is_empty() =>
        {
            Ok((org_id.to_string(), entity_id.to_string()))
        }
        _ => Err(infra::errors::Error::Message(invalid_message.to_string())),
    }
}

// The shared streams can be unreachable at startup, so a queue joins whenever they answer.
async fn run_queue(queue: Box<dyn SuperClusterQueueTrait + Sync + Send>) {
    let topic = queue.topic();
    let mut retry = JetStreamRetry::new(format!(
        "[SUPER_CLUSTER:sync] create queue for topic \"{topic}\""
    ));
    loop {
        if is_offline() {
            return;
        }
        match queue.create_queue().await {
            Ok(()) => break retry.succeeded(),
            Err(e) => retry.failed(&e).await,
        }
    }
    if !LOCAL_NODE.is_compactor() {
        return;
    }
    let mut retry = JetStreamRetry::new(format!(
        "[SUPER_CLUSTER:sync] subscribe to topic \"{topic}\""
    ));
    while !is_offline() {
        let started = Instant::now();
        if let Err(e) = queue.subscribe().await {
            // A subscription that ran was a success: only back-to-back failures grow the pause.
            if started.elapsed() > SUBSCRIBED_AFTER {
                retry.reset();
            }
            retry.failed(&e).await;
        }
    }
}

/// The `incidents` key carries four payloads; older regions skip bytes 94, 103 and 109.
async fn incident_msg(msg: Message) -> infra::errors::Result<()> {
    match msg.message_type {
        MessageType::IncidentUnmute => incidents::process_unmute(msg).await,
        MessageType::IncidentMembership => incidents::process_membership(msg).await,
        MessageType::IncidentLink => incidents::process_link(msg).await,
        _ => incidents::process(msg).await,
    }
}

/// The `dashboard` key carries two payloads; older regions skip byte 96, a public link row.
async fn dashboard_msg(msg: Message) -> infra::errors::Result<()> {
    match msg.message_type {
        MessageType::PublicDashboardsTable => public_dashboards::process(msg).await,
        _ => dashboards::process(msg).await,
    }
}

async fn service_identity_msg(msg: Message) -> infra::errors::Result<()> {
    o2_enterprise::enterprise::super_cluster::queue::service_identity::process(
        msg,
        |org, message| async move { db::service_identity_sync::apply_remote(&org, message).await },
    )
    .await
}

/// The JSON payload of a message whose type carries one struct; no payload is an error.
pub(crate) fn payload<T: serde::de::DeserializeOwned>(msg: &Message) -> infra::errors::Result<T> {
    let value = msg.value.as_ref().ok_or_else(|| {
        infra::errors::Error::Message(format!("no payload in message {}", msg.key))
    })?;
    Ok(config::utils::json::from_slice(value)?)
}

/// Creates a super cluster queue for each super cluster topic and begins
/// polling messages from each queue in a separate thread.
pub async fn init() -> Result<(), anyhow::Error> {
    let meta_queue = MetaQueue {
        on_ai_memory_msg: ai_memory::process,
        on_meta_msg: meta::process,
        on_distinct_values_msg: distinct_values::process,
        on_short_url_msg: short_urls::process,
        on_schema_msg: schemas::process,
        on_alert_msg: alerts::process,
        on_scheduler_msg: scheduler::process,
        on_search_job_msg: search_job::process,
        on_dashboard_msg: dashboards::process,
        on_pipeline_msg: pipelines::process,
        on_cipher_key_msg: cipher_keys::process,
        on_rate_limit_msg: ratelimit::process,
        on_re_patterns_msg: re_pattern::process,
        on_domain_management_msg: domain_management::process,
        on_compactor_manual_job_msg: compactor_manual_jobs::process,
        on_enrichment_file_list_delete_msg: enrichment_table::process_file_list_delete,
        on_kv_msg: kv::process,
        on_service_streams_msg: service_streams::process,
        on_service_identity_msg: service_identity_msg,
        on_rum_analytics_msg: rum_analytics::process,
        on_system_settings_msg: system_settings::process,
        on_ai_toolsets_msg: ai_toolsets::process,
    };
    let schema_queue = SchemasQueue {
        on_schema_msg: schemas::process,
    };
    let alerts_queue = AlertsQueue {
        on_alert_msg: alerts::process,
        on_scheduler_msg: scheduler::process,
        on_incident_msg: incident_msg,
        on_anomaly_detection_msg: anomaly_detection::process,
        on_alert_state_msg: alert_states::process,
        on_downtime_msg: downtimes::process,
        on_alert_ack_msg: alert_acks::process,
        on_alert_composite_msg: alert_composites::process,
    };
    // On-call rides the scheduler topic with the triggers it belongs to, so a
    // response record always lands before the escalation timer that names it.
    let scheduler_queue = SchedulerQueue {
        on_scheduler_msg: scheduler::process,
        on_oncall_msg: oncall::process,
        on_alert_state_msg: alert_states::process,
    };
    let search_jobs_queue = SearchJobsQueue {
        on_search_job_msg: search_job::process,
    };
    let dashboards_queue = DashboardsQueue {
        on_dashboard_msg: dashboard_msg,
        on_report_msg: reports::process,
    };
    let pipelines_queue = PipelinesQueue {
        on_pipeline_msg: pipelines::process,
    };
    let eval_providers_queue = EvalProvidersQueue {
        on_eval_provider_msg: eval_providers::process,
    };
    let eval_score_configs_queue = EvalScoreConfigsQueue {
        on_eval_score_config_msg: eval_score_configs::process,
    };
    let eval_annotation_queues_queue = EvalAnnotationQueuesQueue {
        on_eval_annotation_queue_msg: eval_annotation_queues::process,
    };
    let eval_datasets_queue = EvalDatasetsQueue {
        on_eval_dataset_msg: eval_datasets::process,
    };
    let eval_experiments_queue = EvalExperimentsQueue {
        on_eval_experiment_msg: eval_experiments::process,
    };
    let eval_playground_snapshots_queue = EvalPlaygroundSnapshotsQueue {
        on_eval_playground_snapshot_msg: eval_playground_snapshots::process,
    };
    let eval_scorers_queue = EvalScorersQueue {
        on_eval_scorer_msg: eval_scorers::process,
    };
    let eval_jobs_queue = EvalJobsQueue {
        on_eval_job_msg: eval_jobs::process,
    };
    let folders_queue = FoldersQueue {
        on_folder_msg: folders::process,
    };
    let templates_queue = TemplatesQueue {
        on_template_msg: templates::process,
    };
    let destinations_queue = DestinationsQueue {
        on_destination_msg: destinations::process,
    };
    // One topic, three modules: the subscriber routes on the key's module
    // segment, and an unmatched module falls through to `Ok(())` — so a handler
    // left off here does not fail to compile, it silently drops every message
    // for that table.
    let synthetics_queue = SyntheticsQueue {
        on_synthetics_msg: synthetics::process,
        on_locations_msg: synthetics_locations::process,
        on_probe_tokens_msg: synthetics_probe_tokens::process,
        on_variables_msg: synthetics_variables::process,
    };
    let org_users_queue = OrgUsersQueue {
        on_org_users_msg: org_user::process,
        on_user_msg: user::process,
        on_meta_msg: meta::process,
        on_orgs_msg: organization::process,
        on_org_ingestion_token_msg: org_ingestion_token::process,
    };
    let status_pages_queue = StatusPagesQueue {
        on_status_pages_msg: status_pages::process,
    };
    let queues: Vec<Box<dyn SuperClusterQueueTrait + Sync + Send>> = vec![
        Box::new(meta_queue),
        Box::new(schema_queue),
        Box::new(alerts_queue),
        Box::new(search_jobs_queue),
        Box::new(dashboards_queue),
        Box::new(pipelines_queue),
        Box::new(eval_providers_queue),
        Box::new(eval_score_configs_queue),
        Box::new(eval_annotation_queues_queue),
        Box::new(eval_datasets_queue),
        Box::new(eval_experiments_queue),
        Box::new(eval_playground_snapshots_queue),
        Box::new(eval_scorers_queue),
        Box::new(eval_jobs_queue),
        Box::new(folders_queue),
        Box::new(templates_queue),
        Box::new(destinations_queue),
        Box::new(scheduler_queue),
        Box::new(synthetics_queue),
        Box::new(org_users_queue),
        Box::new(status_pages_queue),
    ];

    for queue in queues {
        tokio::task::spawn(run_queue(queue));
    }
    // The nodes that consume the queue ask; a region that ran an older build dropped SSO writes.
    if LOCAL_NODE.is_compactor() {
        tokio::task::spawn(db::sso_resync::request_resync());
        tokio::task::spawn(db::sso_resync::resume_owed());
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_eval_keys() {
        assert_eq!(
            parse_eval_key(
                "/eval/annotation_queues/org-1/queue-1",
                "annotation_queues",
                "invalid",
            )
            .unwrap(),
            ("org-1".to_string(), "queue-1".to_string())
        );
        assert!(
            parse_eval_key(
                "/eval/annotation_queues/org-1/",
                "annotation_queues",
                "invalid",
            )
            .is_err()
        );
        assert!(parse_eval_key("/eval/scorers/org-1/id-1", "datasets", "invalid").is_err());
        assert!(parse_eval_key("/eval/datasets/org-1/id-1/extra", "datasets", "invalid").is_err());
    }
}
