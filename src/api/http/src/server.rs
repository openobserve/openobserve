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

use std::{cmp::max, net::SocketAddr, time::Duration};

use axum_tracing_opentelemetry::middleware::OtelAxumLayer;
use tokio::sync::OnceCell;
use tower_http::compression::CompressionLayer;

use crate::handler::http::router::create_app_router;

static SIGNALLED: OnceCell<()> = OnceCell::const_new();
static OFFLINE: OnceCell<()> = OnceCell::const_new();

/// Run the primary HTTP frontend.
///
/// The UI route factory remains supplied by the binary so the API crate does
/// not depend on the web crate. It takes the `<base href>` value because the
/// web crate does not depend on `config` either.
pub async fn run(ui_routes: fn(&str) -> axum::Router) -> Result<(), anyhow::Error> {
    let cfg = config::get_config();
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::slack::insights::feed::register(
        openobserve_api_management::request::autoobserve::slack_feed::hooks(),
    );
    #[cfg(feature = "enterprise")]
    openobserve_api_management::request::autoobserve::fix_ports::install();
    let haddr = server_addr()?;
    log::info!(
        "Starting {} server at: {haddr}",
        if cfg.http.tls_enabled {
            "HTTPS"
        } else {
            "HTTP"
        }
    );

    let app = apply_common_middlewares(create_app_router(ui_routes)).layer(CompressionLayer::new());
    let app = if !cfg.common.tracing_enabled
        && (cfg.common.tracing_search_enabled || cfg.common.search_inspector_enabled)
    {
        app
    } else {
        app.layer(otel_layer())
    };

    #[cfg(feature = "enterprise")]
    let listener = crate::domain_listener::spawn();
    let served = serve(haddr, app).await;
    #[cfg(feature = "enterprise")]
    end_listener(listener, served.is_ok()).await;
    served
}

/// Resolve the HTTP listen address from config.
pub fn server_addr() -> Result<SocketAddr, anyhow::Error> {
    let cfg = config::get_config();
    let haddr = if cfg.http.ipv6_enabled {
        format!("[::]:{}", cfg.http.port).parse()?
    } else {
        let ip = if !cfg.http.addr.is_empty() {
            cfg.http.addr.clone()
        } else {
            "0.0.0.0".to_string()
        };
        format!("{}:{}", ip, cfg.http.port).parse()?
    };
    Ok(haddr)
}

/// Apply access logging, slow logging and client IP resolution.
pub fn apply_common_middlewares(app: axum::Router) -> axum::Router {
    let cfg = config::get_config();
    let ip_sources = config::axum::middlewares::resolve_client_ip_sources(&cfg.http.real_ip_source);
    log::info!(
        "HTTP client IP sources (in order, implicit ConnectInfo fallback): {}",
        cfg.http.real_ip_source
    );
    app.layer(config::axum::middlewares::AccessLogLayer::new(
        config::axum::middlewares::get_http_access_log_format(),
    ))
    .layer(config::axum::middlewares::SlowLogLayer::new(
        cfg.limit.http_slow_log_threshold,
    ))
    .layer(axum::middleware::from_fn(
        config::axum::middlewares::extract_real_ip,
    ))
    .layer(axum::Extension(ip_sources))
    .layer(axum::middleware::from_fn(
        crate::handler::http::router::middlewares::retry_after_middleware,
    ))
}

/// Serve a router with the configured TLS and bounded graceful shutdown.
pub async fn serve(haddr: SocketAddr, app: axum::Router) -> Result<(), anyhow::Error> {
    let cfg = config::get_config();
    let handle = axum_server::Handle::new();
    let shutdown_timeout = cfg.limit.http_shutdown_timeout;

    tokio::spawn({
        let handle = handle.clone();
        async move {
            shutdown_signal().await;
            #[cfg(feature = "enterprise")]
            drain_live_sync().await;
            handle.graceful_shutdown(Some(Duration::from_secs(max(1, shutdown_timeout))));
        }
    });

    let service = app.into_make_service_with_connect_info::<SocketAddr>();
    if cfg.http.tls_enabled {
        let tls_config = axum_server::tls_rustls::RustlsConfig::from_pem_file(
            &cfg.http.tls_cert_path,
            &cfg.http.tls_key_path,
        )
        .await?;
        axum_server::bind_rustls(haddr, tls_config)
            .handle(handle)
            .serve(service)
            .await?;
    } else {
        axum_server::bind(haddr)
            .handle(handle)
            .serve(service)
            .await?;
    }

    Ok(())
}

fn otel_layer() -> OtelAxumLayer {
    OtelAxumLayer::default().filter(otel_span_filter)
}

fn otel_span_filter(path: &str) -> bool {
    otel_span_wanted(path, config::meta::logger::otel_middleware_enabled(path))
}

/// The span records the raw path and query, and a hook URL may hold a pasted credential.
fn otel_span_wanted(path: &str, enabled: bool) -> bool {
    enabled && !path.contains("/workflows/hooks/")
}

/// Resolves when the process is told to stop. The OS signals are listened to once, however many
/// servers wait.
pub(crate) async fn shutdown_started() {
    SIGNALLED.get_or_init(wait_for_signal).await;
}

/// AI live streams reconnect elsewhere before HTTP drains; the router must stop picking this node
/// first, or they would land here again.
#[cfg(feature = "enterprise")]
async fn drain_live_sync() {
    use openobserve_core::ai_chat::live;

    if !live::flag_on() {
        return;
    }
    live::begin_drain();
    if !config::get_config().common.local_mode {
        // A stuck coordinator must not hold back the HTTP shutdown, whose timeout starts later.
        let unschedule = async {
            let Some(mut node) =
                infra::cluster::get_node_by_uuid(&config::cluster::LOCAL_NODE.uuid).await
            else {
                return;
            };
            node.scheduled = false;
            if let Err(e) = common::infra::cluster::update_local_node(&node).await {
                log::warn!("[AI-LIVE] cannot unschedule this node before the drain: {e}");
            }
        };
        if tokio::time::timeout(Duration::from_secs(5), unschedule)
            .await
            .is_err()
        {
            log::warn!("[AI-LIVE] unscheduling this node timed out; draining anyway");
        }
    }
    live::drain_streams();
}

/// Resolves when the process is told to stop and this node has left the node list, which is
/// done once per process, whichever server asks first.
async fn shutdown_signal() {
    OFFLINE.get_or_init(go_offline).await;
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};

        let mut sigquit = signal(SignalKind::quit()).unwrap();
        let mut sigterm = signal(SignalKind::terminate()).unwrap();
        let mut sigint = signal(SignalKind::interrupt()).unwrap();

        tokio::select! {
            _ = sigquit.recv() =>  log::info!("SIGQUIT received"),
            _ = sigterm.recv() =>  log::info!("SIGTERM received"),
            _ = sigint.recv() =>   log::info!("SIGINT received"),
        }
    }

    #[cfg(not(unix))]
    {
        use tokio::signal::windows::*;

        let mut sigbreak = ctrl_break().unwrap();
        let mut sigint = ctrl_c().unwrap();
        let mut sigquit = ctrl_close().unwrap();
        let mut sigterm = ctrl_shutdown().unwrap();

        tokio::select! {
            _ = sigbreak.recv() =>  log::info!("ctrl-break received"),
            _ = sigquit.recv() =>  log::info!("ctrl-c received"),
            _ = sigterm.recv() =>  log::info!("ctrl-close received"),
            _ = sigint.recv() =>   log::info!("ctrl-shutdown received"),
        }
    }
}

async fn go_offline() {
    shutdown_started().await;
    // Before going offline: a peer takes the hook worker lock once this node leaves the node list.
    #[cfg(feature = "enterprise")]
    crate::service::workflows::http_trigger::worker::drain_on_shutdown().await;
    // The summary writer needs a schedulable ingester, which may be this node alone.
    openobserve_core::traces::trace_summary::flush_all().await;
    if let Err(e) = common::infra::cluster::set_offline().await {
        log::error!("set offline failed: {e}");
    }
    log::info!("Node is offline");
}

/// Waits for the domain listener to finish draining after the main server stopped cleanly, and
/// stops it at once when the main server never started.
#[cfg(feature = "enterprise")]
async fn end_listener(listener: Option<tokio::task::JoinHandle<()>>, drained: bool) {
    let Some(listener) = listener else {
        return;
    };
    if drained {
        let _ = listener.await;
    } else {
        listener.abort();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use tower::ServiceExt;
    use tracing_subscriber::{Layer, filter::LevelFilter, layer::Context, prelude::*};

    use super::*;

    struct WarnRecorder(Arc<Mutex<usize>>);

    impl<S: tracing::Subscriber> Layer<S> for WarnRecorder {
        fn on_event(&self, event: &tracing::Event<'_>, _: Context<'_, S>) {
            if *event.metadata().level() == tracing::Level::WARN {
                *self.0.lock().unwrap() += 1;
            }
        }
    }

    async fn warnings_per_request(layer: OtelAxumLayer, level: LevelFilter) -> usize {
        let app = axum::Router::new()
            .route("/", axum::routing::get(|| async {}))
            .layer(layer);
        let warnings = Arc::new(Mutex::new(0));
        let subscriber = tracing_subscriber::registry()
            .with(WarnRecorder(Arc::clone(&warnings)).with_filter(level));
        // a lone dispatcher lets parallel tests cache the WARN callsite as disabled
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::default());
        let _guard = tracing::subscriber::set_default(subscriber);
        let request = http::Request::get("/")
            .body(axum::body::Body::empty())
            .unwrap();
        app.oneshot(request).await.unwrap();
        *warnings.lock().unwrap()
    }

    #[test]
    fn hook_routes_never_get_a_request_span() {
        assert!(!otel_span_wanted(
            "/api/v2/acme/workflows/hooks/o2wh_abc",
            true
        ));
        assert!(!otel_span_wanted(
            "/base/api/v2/acme/workflows/hooks/t1/runs/r1",
            true
        ));
        assert!(otel_span_wanted("/api/acme/_search", true));
        assert!(!otel_span_wanted("/api/acme/_search", false));
    }

    #[tokio::test]
    async fn otel_layer_is_silent_when_tracing_is_off() {
        for level in [LevelFilter::INFO, LevelFilter::TRACE] {
            assert!(warnings_per_request(OtelAxumLayer::default(), level).await > 0);
            assert_eq!(warnings_per_request(otel_layer(), level).await, 0);
        }
    }
}
