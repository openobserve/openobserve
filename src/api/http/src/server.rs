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

use axum::{extract::Request, middleware::Next, response::Response};
use axum_server::{accept::NoDelayAcceptor, tls_rustls::RustlsAcceptor};
use axum_tracing_opentelemetry::middleware::OtelAxumLayer;
use http::{Extensions, HeaderMap, HeaderName, HeaderValue, StatusCode, Version, header};
use tokio::sync::OnceCell;
use tower_http::{CompressionLevel, compression::CompressionLayer};

use crate::{handler::http::router::create_app_router, router::http::is_search_stream};

const X_ACCEL_BUFFERING: HeaderName = HeaderName::from_static("x-accel-buffering");
/// One level for zstd, brotli and gzip. Brotli 4 holds four times the memory per open stream, and
/// gzip 6 takes twice the CPU.
const STREAM_COMPRESSION_LEVEL: CompressionLevel = CompressionLevel::Precise(3);

static SIGNALLED: OnceCell<()> = OnceCell::const_new();
static OFFLINE: OnceCell<()> = OnceCell::const_new();

/// Response extension of a search answer sent as an event stream.
#[derive(Clone, Copy)]
struct SearchStream;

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

    let app = compress_responses(apply_common_middlewares(create_app_router(ui_routes)));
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

/// Compresses search streams and ordinary bodies. Live event streams stay as they are.
fn compress_responses(app: axum::Router) -> axum::Router {
    let search_streams = CompressionLayer::new()
        .quality(STREAM_COMPRESSION_LEVEL)
        .compress_when(
            |_: StatusCode, _: Version, _: &HeaderMap, extensions: &Extensions| {
                extensions.get::<SearchStream>().is_some()
            },
        );
    app.layer(axum::middleware::from_fn(mark_search_stream))
        .layer(search_streams)
        .layer(CompressionLayer::new().no_zstd())
}

/// Marks a search stream for compression and asks a proxy in front not to hold it back.
async fn mark_search_stream(request: Request, next: Next) -> Response {
    let search = is_search_stream(request.uri().path());
    let mut response = next.run(request).await;
    if search && is_event_stream(response.headers()) {
        response.extensions_mut().insert(SearchStream);
        response
            .headers_mut()
            .entry(X_ACCEL_BUFFERING)
            .or_insert(HeaderValue::from_static("no"));
    }
    response
}

fn is_event_stream(headers: &HeaderMap) -> bool {
    headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| value.as_bytes().starts_with(b"text/event-stream"))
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
        axum_server::bind(haddr)
            .acceptor(RustlsAcceptor::new(tls_config).acceptor(NoDelayAcceptor::new()))
            .handle(handle)
            .serve(service)
            .await?;
    } else {
        axum_server::bind(haddr)
            .acceptor(NoDelayAcceptor::new())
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
    config::meta::logger::otel_middleware_enabled(path)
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
    use std::{
        convert::Infallible,
        sync::{Arc, Mutex},
    };

    use axum::body::{Body, Bytes};
    use futures::{StreamExt, channel::mpsc};
    use tokio::time::timeout;
    use tower::ServiceExt;
    use tower_http::decompression::DecompressionLayer;
    use tracing_subscriber::{Layer, filter::LevelFilter, layer::Context, prelude::*};

    use super::*;

    const SEARCH: &str = "/api/default/_search_stream";
    const CHAT: &str = "/api/default/ai/chat_stream";
    const EVENTS: &str = "text/event-stream";
    const EVENT_STREAM: Headers = &[("content-type", EVENTS)];
    const JSON: Headers = &[("content-type", "application/json")];
    const BROWSER: &str = "gzip, deflate, br, zstd";
    const WAIT: Duration = Duration::from_secs(5);

    type Headers = &'static [(&'static str, &'static str)];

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

    #[tokio::test]
    async fn otel_layer_is_silent_when_tracing_is_off() {
        for level in [LevelFilter::INFO, LevelFilter::TRACE] {
            assert!(warnings_per_request(OtelAxumLayer::default(), level).await > 0);
            assert_eq!(warnings_per_request(otel_layer(), level).await, 0);
        }
    }

    fn get(path: &str, accept_encoding: &str) -> Request {
        Request::get(path)
            .header(header::ACCEPT_ENCODING, accept_encoding)
            .body(Body::empty())
            .unwrap()
    }

    /// What the server sends for a handler that answers with these headers and a body of 64 bytes.
    async fn sent(request: Request, headers: Headers) -> Response {
        let app = axum::Router::new().fallback(move || async move {
            let mut response = Response::builder();
            for (name, value) in headers {
                response = response.header(*name, *value);
            }
            let body = Body::from("0123456789abcdef".repeat(4));
            response.body(body).unwrap()
        });
        compress_responses(app).oneshot(request).await.unwrap()
    }

    fn values<'a>(response: &'a Response, name: &str) -> Vec<&'a str> {
        let all = response.headers().get_all(name).iter();
        all.map(|value| value.to_str().unwrap()).collect()
    }

    #[tokio::test]
    async fn a_body_is_compressed_by_its_kind_and_what_the_client_accepts() {
        const PROMQL: &str = "/api/default/prometheus/api/v1/query_range";
        const GZIPPED: Headers = &[("content-type", EVENTS), ("content-encoding", "gzip")];
        for (path, headers, accept, expected) in [
            (SEARCH, EVENT_STREAM, BROWSER, vec!["zstd"]),
            (SEARCH, EVENT_STREAM, "gzip, deflate, br", vec!["br"]),
            (SEARCH, EVENT_STREAM, "gzip, deflate", vec!["gzip"]),
            (SEARCH, EVENT_STREAM, "", vec![]),
            (SEARCH, GZIPPED, BROWSER, vec!["gzip"]),
            (CHAT, EVENT_STREAM, BROWSER, vec![]),
            (PROMQL, EVENT_STREAM, BROWSER, vec!["zstd"]),
            (PROMQL, JSON, BROWSER, vec!["br"]),
            ("/api/default/_search", JSON, BROWSER, vec!["br"]),
        ] {
            let response = sent(get(path, accept), headers).await;
            let encodings = values(&response, "content-encoding");
            assert_eq!(encodings, expected, "{path} {headers:?} {accept}");
        }
    }

    #[tokio::test]
    async fn a_search_stream_asks_a_proxy_not_to_hold_it_back() {
        const ALREADY_SET: Headers = &[("content-type", EVENTS), ("x-accel-buffering", "yes")];
        for (path, headers, expected) in [
            (SEARCH, EVENT_STREAM, vec!["no"]),
            (SEARCH, ALREADY_SET, vec!["yes"]),
            (SEARCH, JSON, vec![]),
            (CHAT, EVENT_STREAM, vec![]),
        ] {
            let response = sent(get(path, ""), headers).await;
            let actual = values(&response, "x-accel-buffering");
            assert_eq!(actual, expected, "{path} {headers:?}");
        }
    }

    #[tokio::test]
    async fn an_event_arrives_while_the_search_still_runs() {
        let echo = axum::Router::new().fallback(async |request: Request| {
            ([(header::CONTENT_TYPE, EVENTS)], request.into_body())
        });
        let client = compress_responses(echo).layer(DecompressionLayer::new());
        for encoding in ["zstd", "br", "gzip"] {
            let (events, rx) = mpsc::unbounded();
            let mut request = get(SEARCH, encoding);
            *request.body_mut() = Body::from_stream(rx.map(Ok::<_, Infallible>));
            let response = timeout(WAIT, client.clone().oneshot(request)).await;
            let response = response.unwrap_or_else(|_| panic!("{encoding} holds the start back"));
            let mut body = response.unwrap().into_body().into_data_stream();
            for event in ["data: 1\n\n", "data: 2\n\n"] {
                events.unbounded_send(event).unwrap();
                let read = timeout(WAIT, body.next()).await;
                let read = read.unwrap_or_else(|_| panic!("{encoding} holds {event:?} back"));
                assert_eq!(read.unwrap().unwrap(), Bytes::from(event), "{encoding}");
            }
            drop(events);
            assert!(body.next().await.is_none(), "{encoding}");
        }
    }
}
