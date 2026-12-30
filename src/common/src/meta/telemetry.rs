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

use std::{collections::HashMap, sync::LazyLock, time::Duration};

use config::{
    SIZE_IN_MB,
    cluster::LOCAL_NODE,
    get_config, get_instance_id,
    meta::user::UserRole,
    utils::{json, sysinfo},
};
use hashbrown::HashSet;
use infra::{
    cache::stats,
    cluster::{
        get_cached_online_ingester_nodes, get_cached_online_nodes, get_cached_online_querier_nodes,
    },
    schema::{STREAM_SCHEMAS_LATEST, user_data_org},
    table::dashboards,
};
use segment::{Message, message::Track};
use transform::QUERY_FUNCTIONS;

use crate::infra::config::*;

static TELEMETRY_CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap()
});

#[derive(Clone, Debug, Default)]
pub struct Telemetry {
    pub instance_id: String,
    pub base_info: HashMap<String, json::Value>,
}

impl Telemetry {
    pub fn new() -> Self {
        Telemetry {
            instance_id: "".to_string(),
            base_info: get_base_info(&mut HashMap::new()),
        }
    }

    pub async fn send_track_event(
        &mut self,
        event: &str,
        data: Option<HashMap<String, json::Value>>,
        send_base_info: bool,
        send_zo_data: bool,
    ) {
        #[cfg(not(feature = "cloud"))]
        if !get_config().common.telemetry_enabled {
            return;
        }

        log::info!("sending a track event {event}");
        let mut props = if send_base_info {
            self.base_info.clone()
        } else {
            HashMap::new()
        };

        if let Some(data) = data {
            props.extend(data);
        }

        if send_zo_data {
            add_zo_info(&mut props).await;
        }

        let track_event = Track {
            user: segment::message::User::UserId {
                user_id: segment::message::User::AnonymousId {
                    anonymous_id: get_instance_id(),
                }
                .to_string(),
            },
            event: event.to_string(),
            properties: json::to_value(props).unwrap(),
            timestamp: Some(time::OffsetDateTime::now_utc()),
            ..Default::default()
        };

        // replicates segment::HttpClient::send, which is pinned to an older
        // reqwest than the workspace and cannot take our client
        let res = TELEMETRY_CLIENT
            .post(format!("{}/v1/track", get_config().common.telemetry_url))
            .basic_auth(get_instance_id(), Some(""))
            .json(&Message::from(track_event))
            .send()
            .await
            .and_then(|r| r.error_for_status());

        if res.is_err() {
            log::error!("Error sending event {event}, {res:?}");
        }
    }

    pub async fn heart_beat(&mut self, event: &str, data: Option<HashMap<String, json::Value>>) {
        self.send_track_event(event, data, true, true).await;
    }

    pub async fn send_keyevent_track_event(
        &mut self,
        event: &str,
        data: Option<HashMap<String, json::Value>>,
        send_base_info: bool,
        send_zo_data: bool,
    ) {
        let cfg = get_config();
        if cfg.common.keyevent_telemetry_url.is_empty() {
            log::debug!("Keyevent telemetry URL not configured, skipping keyevent track event");
            return;
        }

        #[cfg(not(feature = "cloud"))]
        if !cfg.common.telemetry_enabled {
            return;
        }

        log::info!("sending a keyevent track event {event}");
        let mut props = if send_base_info {
            self.base_info.clone()
        } else {
            HashMap::new()
        };

        if let Some(data) = data {
            props.extend(data);
        }

        if send_zo_data {
            add_zo_info(&mut props).await;
        }

        let payload = json::json!({
            "user_id": get_instance_id(),
            "event": event,
            "properties": props,
            "timestamp": time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339).unwrap()
        });

        let res = TELEMETRY_CLIENT
            .post(&cfg.common.keyevent_telemetry_url)
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await;

        match res {
            Ok(response) => {
                if !response.status().is_success() {
                    log::error!(
                        "Error sending keyevent {event}, status: {}",
                        response.status()
                    );
                }
            }
            Err(e) => {
                log::error!("Error sending keyevent {event}, {e:?}");
            }
        }
    }
}

#[derive(Debug, Default, PartialEq)]
struct StreamCounts {
    orgs: usize,
    streams: usize,
    logs: usize,
    metrics: usize,
    traces: usize,
    user: usize,
}

pub fn get_base_info(data: &mut HashMap<String, json::Value>) -> HashMap<String, json::Value> {
    let cfg = get_config();
    #[expect(
        clippy::disallowed_methods,
        reason = "reports node memory, sizes nothing"
    )]
    let total_memory = sysinfo::get_memory_limit();
    data.insert("cpu_count".to_string(), sysinfo::get_cpu_limit().into());
    data.insert("total_memory".to_string(), total_memory.into());
    data.insert("os".to_string(), sysinfo::os::get_os_name().into());
    data.insert(
        "os_release".to_string(),
        sysinfo::os::get_os_version().into(),
    );
    data.insert(
        "time_zone".to_string(),
        chrono::Local::now().offset().local_minus_utc().into(),
    );
    data.insert(
        "host_name".to_string(),
        cfg.common.instance_name.clone().into(),
    );
    data.insert("node_role".to_string(), cfg.common.node_role.clone().into());
    data.insert(
        "meta_store".to_string(),
        cfg.common.meta_store.clone().into(),
    );
    data.insert(
        "cluster_coordinator".to_string(),
        cfg.common.cluster_coordinator.clone().into(),
    );
    data.insert("zo_version".to_string(), config::VERSION.to_owned().into());
    data.insert(
        "deployment_type".to_string(),
        match cfg!(feature = "enterprise") {
            false => "open_source".to_string(),
            true => "enterprise".to_string(),
        }
        .into(),
    );

    data.clone()
}

pub async fn add_zo_info(data: &mut HashMap<String, json::Value>) {
    let r = STREAM_SCHEMAS_LATEST.read().await;
    let counts = count_streams(r.keys().map(|key| key.as_str()));
    drop(r);

    let cfg = get_config();
    data.insert("num_org".to_string(), counts.orgs.into());
    data.insert("num_streams".to_string(), counts.streams.into());
    data.insert("num_logs_streams".to_string(), counts.logs.into());
    data.insert("num_metrics_streams".to_string(), counts.metrics.into());
    data.insert("num_traces_streams".to_string(), counts.traces.into());
    data.insert("num_user_streams".to_string(), counts.user.into());
    data.insert("num_users".to_string(), USERS.len().into());
    data.insert(
        "num_service_accounts".to_string(),
        count_service_accounts(ORG_USERS.iter().map(|m| (m.email.clone(), m.role.clone()))).into(),
    );
    data.insert(
        "is_local_mode".to_string(),
        json::Value::Bool(cfg.common.local_mode),
    );
    if cfg.common.local_mode {
        data.insert(
            "local_mode_storage".to_string(),
            cfg.common.local_mode_storage.clone().into(),
        );
    }
    match dashboards::count_all().await {
        Ok(count) => {
            data.insert("num_dashboards".to_string(), count.into());
        }
        Err(e) => {
            log::error!("Error getting dashboards {e}");
        }
    }

    if !LOCAL_NODE.is_single_node() {
        match get_cached_online_nodes().await {
            Some(nodes) => {
                data.insert("is_HA_mode".to_string(), json::Value::Bool(true));
                data.insert("number_of_nodes".to_string(), nodes.len().into());
                data.insert(
                    "querier_nodes".to_string(),
                    get_cached_online_querier_nodes(None)
                        .await
                        .unwrap_or_default()
                        .len()
                        .into(),
                );
                data.insert(
                    "ingester_nodes".to_string(),
                    get_cached_online_ingester_nodes()
                        .await
                        .unwrap_or_default()
                        .len()
                        .into(),
                );
            }
            None => {
                data.insert("is_HA_mode".to_string(), json::Value::Bool(false));
            }
        }
    }
    let mut streams_orig_size: f64 = 0.0;
    let mut streams_compressed_size: f64 = 0.0;
    let mut logs_orig_size: f64 = 0.0;
    let mut logs_compressed_size: f64 = 0.0;
    let mut metrics_orig_size: f64 = 0.0;
    let mut metrics_compressed_size: f64 = 0.0;
    let mut traces_orig_size: f64 = 0.0;
    let mut traces_compressed_size: f64 = 0.0;
    for stats in stats::get_stats().iter() {
        streams_orig_size += stats.storage_size;
        streams_compressed_size += stats.compressed_size;

        let stream_type = stats.key().split('/').collect::<Vec<&str>>();
        if stream_type.len() < 2 {
            continue;
        }
        match stream_type[1] {
            "logs" => {
                logs_orig_size += stats.storage_size;
                logs_compressed_size += stats.compressed_size;
            }
            "metrics" => {
                metrics_orig_size += stats.storage_size;
                metrics_compressed_size += stats.compressed_size;
            }
            "traces" => {
                traces_orig_size += stats.storage_size;
                traces_compressed_size += stats.compressed_size;
            }
            _ => (),
        }
    }
    data.insert(
        "streams_total_size_mb".to_string(),
        format!("{:.0}", (streams_orig_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "streams_compressed_size_mb".to_string(),
        format!("{:.0}", (streams_compressed_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "metrics_orig_size".to_string(),
        format!("{:.0}", (metrics_orig_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "metrics_compressed_size".to_string(),
        format!("{:.0}", (metrics_compressed_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "logs_orig_size".to_string(),
        format!("{:.0}", (logs_orig_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "logs_compressed_size".to_string(),
        format!("{:.0}", (logs_compressed_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "traces_orig_size".to_string(),
        format!("{:.0}", (traces_orig_size / SIZE_IN_MB)).into(),
    );
    data.insert(
        "traces_compressed_size".to_string(),
        format!("{:.0}", (traces_compressed_size / SIZE_IN_MB)).into(),
    );

    data.insert(
        "num_query_functions".to_string(),
        QUERY_FUNCTIONS.len().into(),
    );

    let mut rt_alerts = 0;
    let mut scheduled_alerts = 0;
    let alert_cacher = ALERTS.read().await;
    for (_, (_, alert)) in alert_cacher.iter() {
        if alert.is_real_time {
            rt_alerts += 1
        } else {
            scheduled_alerts += 1
        }
    }
    drop(alert_cacher);
    data.insert("real_time_alerts".to_string(), rt_alerts.into());
    data.insert("scheduled_alerts".to_string(), scheduled_alerts.into());
}

/// Counts streams from their `org/type/name` keys.
fn count_streams<'a>(keys: impl Iterator<Item = &'a str>) -> StreamCounts {
    let mut counts = StreamCounts::default();
    let mut orgs = HashSet::new();
    for key in keys {
        counts.streams += 1;
        let mut parts = key.splitn(3, '/');
        orgs.extend(parts.next());
        match parts.next() {
            Some("logs") => counts.logs += 1,
            Some("metrics") => counts.metrics += 1,
            Some("traces") => counts.traces += 1,
            _ => (),
        }
        if user_data_org(key).is_some() {
            counts.user += 1;
        }
    }
    counts.orgs = orgs.len();
    counts
}

/// Counts distinct emails that are a service account in every org they belong to.
fn count_service_accounts(memberships: impl Iterator<Item = (String, UserRole)>) -> usize {
    let mut service_only: HashMap<String, bool> = HashMap::new();
    for (email, role) in memberships {
        // `USERS` is keyed by lowercase email, and `num_users` counts those keys.
        *service_only.entry(email.to_lowercase()).or_insert(true) &= role.is_service_account();
    }
    service_only.values().filter(|only| **only).count()
}

#[cfg(test)]
mod test_telemetry {
    use tokio::{io::AsyncReadExt, net::TcpListener};

    use super::*;

    #[tokio::test]
    async fn test_telemetry_new() {
        let tel = Telemetry::new();
        let mut props = tel.base_info.clone();
        add_zo_info(&mut props).await;
        assert!(!tel.base_info.is_empty())
    }

    #[tokio::test]
    async fn telemetry_client_gives_up_on_a_server_that_never_answers() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let request = tokio::spawn(TELEMETRY_CLIENT.post(url).body("{}").send());
        let (mut stream, _) = listener.accept().await.unwrap();
        // The client is past its connect timeout once a byte arrives.
        stream.read_u8().await.unwrap();

        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let result = tokio::time::timeout(Duration::from_secs(60), request)
            .await
            .expect("the client has no overall timeout")
            .unwrap();
        assert!(result.unwrap_err().is_timeout());
        assert!(started.elapsed() <= Duration::from_secs(11));
    }

    #[test]
    fn count_streams_splits_user_streams_from_internal_ones() {
        let keys = [
            "acme/logs/app",
            "acme/logs/slo_slices",
            "acme/metrics/up/with/slash",
            "acme/traces/default",
            "other/traces/_o2_internal",
            "other/metadata/trace_list_index",
        ];
        assert_eq!(
            count_streams(keys.into_iter()),
            StreamCounts {
                orgs: 2,
                streams: 6,
                logs: 2,
                metrics: 1,
                traces: 2,
                user: 3,
            }
        );
    }

    #[test]
    fn count_service_accounts_needs_the_role_in_every_org() {
        let cases = [
            (
                "a person in two orgs",
                vec![("p@x", UserRole::Admin), ("p@x", UserRole::Viewer)],
                0,
            ),
            (
                "one account in two orgs",
                vec![
                    ("s@x", UserRole::ServiceAccount),
                    ("S@x", UserRole::SreAgent),
                ],
                1,
            ),
            (
                "a service account and a person",
                vec![("m@x", UserRole::ServiceAccount), ("M@x", UserRole::Editor)],
                0,
            ),
            (
                "a person and a service account",
                vec![("m@x", UserRole::Editor), ("m@x", UserRole::ServiceAccount)],
                0,
            ),
            (
                "a person beside an account",
                vec![("p@x", UserRole::User), ("s@x", UserRole::ServiceAccount)],
                1,
            ),
        ];
        for (name, memberships, expected) in cases {
            let memberships = memberships
                .into_iter()
                .map(|(email, role)| (email.to_string(), role));
            assert_eq!(count_service_accounts(memberships), expected, "{name}");
        }
    }

    #[test]
    fn test_get_base_info_populates_required_keys() {
        let mut data = HashMap::new();
        let result = get_base_info(&mut data);
        assert!(result.contains_key("cpu_count"));
        assert!(result.contains_key("total_memory"));
        assert!(result.contains_key("os"));
        assert!(result.contains_key("zo_version"));
        assert!(result.contains_key("deployment_type"));
        assert!(result.contains_key("host_name"));
        assert_eq!(result["node_role"], get_config().common.node_role);
        assert!(!result.contains_key("free_memory"));
    }

    #[test]
    fn test_get_base_info_deployment_type_names_the_build() {
        let mut data = HashMap::new();
        let result = get_base_info(&mut data);
        let deployment_type = result["deployment_type"].as_str().unwrap();
        let expected = if cfg!(feature = "enterprise") {
            "enterprise"
        } else {
            "open_source"
        };
        assert_eq!(deployment_type, expected);
    }

    #[test]
    fn test_get_base_info_zo_version_nonempty() {
        let mut data = HashMap::new();
        let result = get_base_info(&mut data);
        let version = result["zo_version"].as_str().unwrap();
        assert!(!version.is_empty());
    }

    #[test]
    fn test_get_base_info_mutates_input_data() {
        let mut data = HashMap::new();
        get_base_info(&mut data);
        assert!(data.contains_key("cpu_count"));
    }
}
