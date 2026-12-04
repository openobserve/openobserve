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

//! Logging and OpenTelemetry tracing setup.
//!
//! This lives in the library rather than in `main.rs` on purpose. Composing the
//! `tracing_subscriber` layer stack and the OTLP exporter / span-processor chain
//! instantiates very large generic types, and everything `main.rs` monomorphizes
//! is emitted into the binary's own codegen units -- the last unit on the
//! build's critical path, which no other unit can overlap with. The library unit
//! compiles in parallel with the API crates instead, so the same work costs less
//! wall clock.

use std::{collections::HashMap, str::FromStr, sync::Arc, time::Duration};

use config::{META_ORG_ID, cluster::LOCAL_NODE, get_config};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::ai;
use opentelemetry::{KeyValue, global, trace::TracerProvider};
use opentelemetry_otlp::{WithExportConfig, WithHttpConfig, WithTonicConfig};
use opentelemetry_sdk::{Resource, propagation::TraceContextPropagator};
use rustls::pki_types::{CertificateDer, pem::PemObject};
use tonic::{
    codec::CompressionEncoding,
    metadata::{MetadataKey, MetadataMap, MetadataValue},
    transport::{Certificate, Channel, ClientTlsConfig, Endpoint},
};
use tracing::instrument::WithSubscriber;
use tracing_opentelemetry::OpenTelemetryLayer;
use tracing_subscriber::{
    EnvFilter, Registry,
    filter::{FilterExt, LevelFilter as TracingLevelFilter, Targets},
    fmt::Layer,
    prelude::*,
};

/// Setup the tracing related components
pub fn setup_logs() -> tracing_appender::non_blocking::WorkerGuard {
    use tracing_subscriber::fmt::writer::BoxMakeWriter;

    let cfg = get_config();
    let (writer, guard) = if cfg.log.file_dir.is_empty() {
        let (non_blocking, _guard) = tracing_appender::non_blocking(std::io::stdout());
        (BoxMakeWriter::new(non_blocking), _guard)
    } else {
        let file_name_prefix = if cfg.log.file_name_prefix.is_empty() {
            format!("o2.{}.log", cfg.common.instance_name.as_str())
        } else {
            cfg.log.file_name_prefix.to_string()
        };
        let file_appender = tracing_appender::rolling::daily(&cfg.log.file_dir, file_name_prefix);
        let (non_blocking, _guard) = tracing_appender::non_blocking(file_appender);
        (BoxMakeWriter::new(non_blocking), _guard)
    };
    let layer = if cfg.log.json_format {
        Layer::default()
            .with_writer(writer)
            .with_timer(config::meta::logger::CustomTimeFormat)
            .with_ansi(false)
            .json()
            .with_current_span(false)
            .with_span_list(false)
            .boxed()
    } else {
        Layer::default()
            .with_writer(writer)
            .with_ansi(false)
            .with_target(true)
            .event_format(config::meta::logger::O2Formatter::default())
            .boxed()
    };

    tracing_subscriber::registry()
        .with(
            EnvFilter::builder()
                .with_default_directive(TracingLevelFilter::INFO.into())
                .from_env_lossy(),
        )
        .with(layer)
        .init();
    guard
}

/// Custom span processor that filters spans based on their name prefix
#[cfg(feature = "enterprise")]
#[derive(Debug)]
struct FilteringSpanProcessor<P> {
    inner: P,
    prefix_filter: Option<String>,
}

#[cfg(feature = "enterprise")]
impl<P> FilteringSpanProcessor<P> {
    fn new(inner: P, prefix_filter: Option<String>) -> Self {
        Self {
            inner,
            prefix_filter,
        }
    }
}

#[cfg(feature = "enterprise")]
impl<P: opentelemetry_sdk::trace::SpanProcessor> opentelemetry_sdk::trace::SpanProcessor
    for FilteringSpanProcessor<P>
{
    fn on_start(&self, span: &mut opentelemetry_sdk::trace::Span, cx: &opentelemetry::Context) {
        // Always call inner on_start - we can only filter on_end when we have the full span data
        self.inner.on_start(span, cx);
    }

    fn on_end(&self, span: opentelemetry_sdk::trace::SpanData) {
        // If no filter is set, pass through all spans
        if let Some(prefix) = &self.prefix_filter {
            let span_name = span.name.as_ref();
            // Only process spans that match the prefix
            if !span_name.starts_with(prefix) {
                return;
            }
        }
        self.inner.on_end(span);
    }

    fn force_flush(&self) -> Result<(), opentelemetry_sdk::error::OTelSdkError> {
        self.inner.force_flush()
    }

    fn shutdown(&self) -> Result<(), opentelemetry_sdk::error::OTelSdkError> {
        self.inner.shutdown()
    }

    fn shutdown_with_timeout(
        &self,
        timeout: std::time::Duration,
    ) -> Result<(), opentelemetry_sdk::error::OTelSdkError> {
        self.inner.shutdown_with_timeout(timeout)
    }
}

/// Custom SpanExporter that ingests traces directly into the _meta org.
/// This is used by the search inspector feature to ensure search profiling
/// traces are always available in the _meta org, regardless of where the user's
/// OTLP endpoint points.
///
/// Handles both single-node and multi-node deployments:
/// - Ingester nodes: calls `handle_otlp_request` directly
/// - Non-ingester nodes (e.g. queriers): forwards via gRPC to an ingester
#[derive(Debug)]
struct MetaOrgTraceExporter {
    resource: opentelemetry_proto::transform::common::tonic::ResourceAttributesWithSchema,
}

impl MetaOrgTraceExporter {
    fn new(
        resource: opentelemetry_proto::transform::common::tonic::ResourceAttributesWithSchema,
    ) -> Self {
        Self { resource }
    }
}

impl opentelemetry_sdk::trace::SpanExporter for MetaOrgTraceExporter {
    fn export(
        &self,
        batch: Vec<opentelemetry_sdk::trace::SpanData>,
    ) -> impl std::future::Future<Output = opentelemetry_sdk::error::OTelSdkResult> + Send {
        // Convert SpanData to ExportTraceServiceRequest synchronously
        // so we don't hold a borrow on &self across await points
        let resource_spans =
            opentelemetry_proto::transform::trace::tonic::group_spans_by_resource_and_scope(
                batch,
                &self.resource,
            );
        let request = opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest {
            resource_spans,
        };

        async move {
            if LOCAL_NODE.is_ingester() {
                // Ingest directly on ingester nodes
                match openobserve_core::traces::handle_otlp_request(
                    META_ORG_ID,
                    request,
                    config::meta::otlp::OtlpRequestType::HttpJson,
                    None,
                    ingestion_common::IngestUser::SystemJob(
                        ingestion_common::SystemJobType::SelfReporting,
                    ),
                )
                .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        log::debug!("[SEARCH-INSPECTOR] Successfully ingested traces to _meta org");
                        Ok(())
                    }
                    Ok(resp) => {
                        log::error!(
                            "[SEARCH-INSPECTOR] Error ingesting traces to _meta org: status={}",
                            resp.status()
                        );
                        Err(opentelemetry_sdk::error::OTelSdkError::InternalFailure(
                            format!("Failed to ingest traces: status={}", resp.status()),
                        ))
                    }
                    Err(e) => {
                        log::error!("[SEARCH-INSPECTOR] Error ingesting traces to _meta org: {e}");
                        Err(opentelemetry_sdk::error::OTelSdkError::InternalFailure(
                            format!("Failed to ingest traces: {e}"),
                        ))
                    }
                }
            } else {
                // Forward to an ingester node via gRPC
                let cfg = get_config();
                let token = match config::meta::cluster::get_internal_grpc_token()
                    .parse::<tonic::metadata::MetadataValue<_>>()
                {
                    Ok(token) => token,
                    Err(e) => {
                        log::error!("[SEARCH-INSPECTOR] Failed to parse internal gRPC token: {e}");
                        return Err(opentelemetry_sdk::error::OTelSdkError::InternalFailure(
                            format!("Failed to parse gRPC token: {e}"),
                        ));
                    }
                };

                let (_addr, channel) = match openobserve_node::grpc::get_ingester_channel().await {
                    Ok(v) => v,
                    Err(e) => {
                        log::error!("[SEARCH-INSPECTOR] Failed to get ingester channel: {e}");
                        return Err(opentelemetry_sdk::error::OTelSdkError::InternalFailure(
                            format!("No ingester available: {e}"),
                        ));
                    }
                };

                let client = opentelemetry_proto::tonic::collector::trace::v1::trace_service_client::TraceServiceClient::with_interceptor(
                    channel,
                    move |mut req: tonic::Request<()>| {
                        req.metadata_mut().insert("authorization", token.clone());
                        Ok(req)
                    },
                );

                let org_header_key: MetadataKey<_> = cfg.grpc.org_header_key.parse().unwrap();
                let mut grpc_request = tonic::Request::new(request);
                grpc_request.metadata_mut().insert(
                    org_header_key,
                    META_ORG_ID
                        .parse::<tonic::metadata::MetadataValue<_>>()
                        .unwrap(),
                );

                match client
                    .send_compressed(CompressionEncoding::Gzip)
                    .accept_compressed(CompressionEncoding::Gzip)
                    .max_decoding_message_size(cfg.grpc.max_message_size * 1024 * 1024)
                    .max_encoding_message_size(cfg.grpc.max_message_size * 1024 * 1024)
                    .export(grpc_request)
                    // a traced export emits a CLIENT span this exporter forwards again, forever
                    .with_subscriber(tracing::subscriber::NoSubscriber::default())
                    .await
                {
                    Ok(_) => {
                        log::debug!(
                            "[SEARCH-INSPECTOR] Successfully forwarded traces to ingester for _meta org"
                        );
                        Ok(())
                    }
                    Err(e) => {
                        log::error!("[SEARCH-INSPECTOR] Error forwarding traces to ingester: {e}");
                        Err(opentelemetry_sdk::error::OTelSdkError::InternalFailure(
                            format!("Failed to forward traces to ingester: {e}"),
                        ))
                    }
                }
            }
        }
    }
}

/// Build the OpenTelemetry tracer provider and install it as the global tracing
/// subscriber.
///
/// Span processors are attached conditionally, and a deployment can end up with
/// several at once:
/// - the main OTLP exporter, when `ZO_TRACING_ENABLED` or `ZO_TRACING_SEARCH_ENABLED` is set — over
///   gRPC if `ZO_OTEL_OTLP_GRPC_URL` is set, otherwise over HTTP to `ZO_OTEL_OTLP_URL`;
/// - an `ai.*`-filtered exporter (enterprise), when AI tracing is on but general tracing is not,
///   plus a second one to the eval platform if `O2_AI_EVAL_OTLP_ENDPOINT` is set;
/// - `MetaOrgTraceExporter`, when `ZO_SEARCH_INSPECTOR_ENABLED` is set, which ingests into the
///   `_meta` org rather than the configured OTLP endpoint.
///
/// Returns the provider so the caller can hold it for the process lifetime and
/// shut it down — dropping it early stops spans from being exported. This and
/// [`setup_logs`] both call `.init()`, so exactly one of them may run per
/// process.
pub fn enable_tracing() -> Result<opentelemetry_sdk::trace::SdkTracerProvider, anyhow::Error> {
    let cfg = get_config();
    opentelemetry::global::set_text_map_propagator(TraceContextPropagator::new());

    let mut tracer_builder = opentelemetry_sdk::trace::SdkTracerProvider::builder();
    let mut otlp_in_use = false;

    // Add main OpenObserve OTLP exporter (if general tracing is enabled)
    if cfg.common.tracing_enabled || cfg.common.tracing_search_enabled {
        tracer_builder = if cfg.common.otel_otlp_grpc_url.is_empty() {
            tracer_builder.with_span_processor(
            opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                {
                    let mut headers = HashMap::new();
                    headers.insert(
                        cfg.common.tracing_header_key.clone(),
                        cfg.common.tracing_header_value.clone(),
                    );
                    opentelemetry_otlp::SpanExporter::builder()
                        .with_http()
                        .with_http_client(otlp_http_client(
                            cfg.common.tracing_tls_skip_verify,
                            &cfg.common.tracing_tls_ca_bundle_path,
                        )?)
                        .with_endpoint(&cfg.common.otel_otlp_url)
                        .with_headers(headers)
                        .build()?
                },
                opentelemetry_sdk::runtime::Tokio,
            )
            .build(),
        )
        } else {
            tracer_builder.with_span_processor(
            opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                {
                    let mut metadata = MetadataMap::new();
                    metadata.insert(
                        MetadataKey::from_str(&cfg.common.tracing_header_key).unwrap(),
                        MetadataValue::from_str(&cfg.common.tracing_header_value).unwrap(),
                    );
                    metadata.insert(
                        MetadataKey::from_str(&cfg.grpc.org_header_key).unwrap(),
                        MetadataValue::from_str(&cfg.common.tracing_grpc_header_org).unwrap(),
                    );
                    metadata.insert(
                        MetadataKey::from_str(&cfg.grpc.stream_header_key).unwrap(),
                        MetadataValue::from_str(&cfg.common.tracing_grpc_header_stream_name)
                            .unwrap(),
                    );
                    opentelemetry_otlp::SpanExporter::builder()
                        .with_tonic()
                        .with_channel(otlp_grpc_channel(
                            &cfg.common.otel_otlp_grpc_url,
                            cfg.common.tracing_tls_skip_verify,
                            &cfg.common.tracing_tls_ca_bundle_path,
                        )?)
                        .with_metadata(metadata)
                        .with_protocol(opentelemetry_otlp::Protocol::Grpc)
                        .build()?
                },
                opentelemetry_sdk::runtime::Tokio,
            )
            .build(),
        )
        };
        log::info!("Main OpenObserve OTLP exporter configured");
        otlp_in_use = true;
    }

    // Handle AI tracing (enterprise feature)
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
        let o2_cfg = get_o2_config();

        // If AI tracing is enabled but general tracing is NOT enabled,
        // we need to add OpenObserve OTLP exporter for AI traces
        if o2_cfg.ai.tracing_enabled
            && !cfg.common.tracing_enabled
            && !cfg.common.tracing_search_enabled
        {
            log::info!("AI tracing enabled independently - configuring OpenObserve OTLP exporter");

            // Add OpenObserve exporter for AI traces
            if !cfg.common.otel_otlp_url.is_empty() {
                let mut headers = HashMap::new();
                headers.insert(
                    cfg.common.tracing_header_key.clone(),
                    cfg.common.tracing_header_value.clone(),
                );

                let oo_exporter = opentelemetry_otlp::SpanExporter::builder()
                    .with_http()
                    .with_http_client(otlp_http_client(
                        cfg.common.tracing_tls_skip_verify,
                        &cfg.common.tracing_tls_ca_bundle_path,
                    )?)
                    .with_endpoint(&cfg.common.otel_otlp_url)
                    .with_headers(headers)
                    .build()?;

                let oo_processor = opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                    oo_exporter,
                    opentelemetry_sdk::runtime::Tokio,
                )
                .build();

                // Wrap with filtering processor to only send AI traces
                let filtered_processor = FilteringSpanProcessor::new(
                    oo_processor,
                    Some("ai.".to_string()), // Only send spans starting with "ai."
                );

                tracer_builder = tracer_builder.with_span_processor(filtered_processor);
                log::info!(
                    "AI traces (ai.* spans only) will be sent to OpenObserve: {}",
                    cfg.common.otel_otlp_url
                );
                otlp_in_use = true;
            } else if !cfg.common.otel_otlp_grpc_url.is_empty() {
                let mut metadata = MetadataMap::new();
                metadata.insert(
                    MetadataKey::from_str(&cfg.common.tracing_header_key).unwrap(),
                    MetadataValue::from_str(&cfg.common.tracing_header_value).unwrap(),
                );

                let oo_exporter = opentelemetry_otlp::SpanExporter::builder()
                    .with_tonic()
                    .with_channel(otlp_grpc_channel(
                        &cfg.common.otel_otlp_grpc_url,
                        cfg.common.tracing_tls_skip_verify,
                        &cfg.common.tracing_tls_ca_bundle_path,
                    )?)
                    .with_metadata(metadata)
                    .with_protocol(opentelemetry_otlp::Protocol::Grpc)
                    .build()?;

                let oo_processor = opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                    oo_exporter,
                    opentelemetry_sdk::runtime::Tokio,
                )
                .build();

                // Wrap with filtering processor to only send AI traces
                let filtered_processor = FilteringSpanProcessor::new(
                    oo_processor,
                    Some("ai.".to_string()), // Only send spans starting with "ai."
                );

                tracer_builder = tracer_builder.with_span_processor(filtered_processor);
                log::info!(
                    "AI traces (ai.* spans only) will be sent to OpenObserve (gRPC): {}",
                    cfg.common.otel_otlp_grpc_url
                );
                otlp_in_use = true;
            } else {
                log::warn!(
                    "AI tracing enabled but ZO_OTEL_OTLP_URL not configured - AI traces will not be exported"
                );
            }
        }

        // Additionally, if O2_AI_EVAL_OTLP_ENDPOINT is set, send AI traces to evaluation platform
        // too
        let eval_endpoint = std::env::var("O2_AI_EVAL_OTLP_ENDPOINT")
            .ok()
            .or_else(|| o2_cfg.ai.eval_otlp_endpoint.clone())
            .filter(|s| !s.is_empty());

        if let Some(endpoint) = eval_endpoint {
            log::info!(
                "Configuring additional AI evaluation OTLP exporter to: {}",
                endpoint
            );

            let eval_exporter = opentelemetry_otlp::SpanExporter::builder()
                .with_tonic()
                .with_channel(otlp_grpc_channel(
                    &endpoint,
                    cfg.common.tracing_tls_skip_verify,
                    &cfg.common.tracing_tls_ca_bundle_path,
                )?)
                .build()?;

            let eval_processor = opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                eval_exporter,
                opentelemetry_sdk::runtime::Tokio,
            )
            .build();

            // Wrap with filtering processor to only send AI traces
            let filtered_eval_processor =
                FilteringSpanProcessor::new(eval_processor, Some("ai.".to_string()));

            tracer_builder = tracer_builder.with_span_processor(filtered_eval_processor);
            otlp_in_use = true;
            log::info!(
                "AI evaluation OTLP exporter configured - AI traces (ai.* spans only) will be sent to evaluation platform"
            );
        }
    }

    // Build resource attributes (base + extra envs)
    let mut resource_attrs = vec![
        KeyValue::new("service.name", cfg.common.node_role.to_string()),
        KeyValue::new("service.instance", cfg.common.instance_name.to_string()),
        KeyValue::new("service.version", config::VERSION),
    ];
    for env_name in cfg
        .common
        .tracing_extra_envs
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if let Ok(val) = std::env::var(env_name)
            && !val.is_empty()
        {
            resource_attrs.push(KeyValue::new(env_name.to_lowercase(), val));
        }
    }

    // If search inspector is enabled, add a span processor that ingests traces
    // directly into the _meta org. This ensures search profiling data is always
    // available in _meta regardless of where the user's OTLP endpoint points.
    if cfg.common.search_inspector_enabled {
        let resource = Resource::builder()
            .with_attributes(resource_attrs.clone())
            .build();
        let resource_attrs =
            opentelemetry_proto::transform::common::tonic::ResourceAttributesWithSchema::from(
                &resource,
            );
        let meta_exporter = MetaOrgTraceExporter::new(resource_attrs);
        let meta_processor =
            opentelemetry_sdk::trace::span_processor_with_async_runtime::BatchSpanProcessor::builder(
                meta_exporter,
                opentelemetry_sdk::runtime::Tokio,
            )
            .build();
        tracer_builder = tracer_builder.with_span_processor(meta_processor);
        log::info!(
            "Search inspector OTLP exporter configured - traces will be ingested to _meta org"
        );
    }

    // Add UUID v7 ID generator and resource attributes
    tracer_builder = tracer_builder.with_id_generator({
        #[cfg(feature = "enterprise")]
        {
            ai::agent::tracing::UuidV7IdGenerator
        }
        #[cfg(not(feature = "enterprise"))]
        {
            opentelemetry_sdk::trace::RandomIdGenerator::default()
        }
    });

    let tracer =
        tracer_builder.with_resource(Resource::builder().with_attributes(resource_attrs).build());

    // build
    let tracer = tracer.build();

    let layer = if cfg.log.json_format {
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .json()
            .boxed()
    } else {
        tracing_subscriber::fmt::layer().with_ansi(false).boxed()
    };

    // TRACE-level middleware spans carry traceparent propagation, so RUST_LOG must not drop them
    let middleware_spans = Targets::new().with_target(
        config::meta::logger::OTEL_MIDDLEWARE_TARGET,
        TracingLevelFilter::TRACE,
    );
    // search inspector needs info-level spans/events: RUST_LOG must not gate the OTel layer
    let otel_filter = if cfg.common.search_inspector_enabled {
        FilterExt::boxed(
            EnvFilter::new(&cfg.log.level)
                .or(TracingLevelFilter::INFO)
                .or(middleware_spans),
        )
    } else {
        FilterExt::boxed(EnvFilter::new(&cfg.log.level).or(middleware_spans))
    };

    global::set_tracer_provider(tracer.clone());
    Registry::default()
        .with(layer.with_filter(EnvFilter::new(&cfg.log.level)))
        .with(
            OpenTelemetryLayer::new(tracer.tracer("tracing-otel-subscriber"))
                .with_filter(otel_filter),
        )
        .init();
    config::meta::logger::mark_otel_layer_installed();
    if otlp_in_use {
        log_otlp_tls_mode(
            cfg.common.tracing_tls_skip_verify,
            &cfg.common.tracing_tls_ca_bundle_path,
        );
    }

    // Return the tracer provider
    Ok(tracer)
}

/// Client for the OTLP HTTP exporters; trusts the webpki roots plus the PEM bundle.
fn otlp_http_client(skip_verify: bool, ca_bundle_path: &str) -> anyhow::Result<reqwest::Client> {
    let bundle = read_ca_bundle(ca_bundle_path)?;
    let mut roots = webpki_root_certs::TLS_SERVER_ROOT_CERTS
        .iter()
        .map(|cert| reqwest::Certificate::from_der(cert))
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(pem) = bundle {
        roots.extend(reqwest::Certificate::from_pem_bundle(&pem)?);
    }
    // Only these roots, never the OS store, so hosts without one still start.
    Ok(reqwest::Client::builder()
        .tls_certs_only(roots)
        .danger_accept_invalid_certs(skip_verify)
        .timeout(Duration::from_secs(10))
        .connect_timeout(Duration::from_secs(5))
        .pool_idle_timeout(Duration::from_secs(60))
        .pool_max_idle_per_host(10)
        .build()?)
}

/// Lazy channel for the OTLP gRPC exporters; TLS applies only to `https` endpoints.
fn otlp_grpc_channel(
    endpoint: &str,
    skip_verify: bool,
    ca_bundle_path: &str,
) -> anyhow::Result<Channel> {
    let bundle = read_ca_bundle(ca_bundle_path)?;
    // A custom channel bypasses the exporter's own timeout, so its 10s default is set here.
    let mut channel = Endpoint::from_shared(endpoint.to_string())?.timeout(Duration::from_secs(10));
    if channel.uri().scheme_str() == Some("https") {
        channel = if skip_verify {
            // The verifier reads only signature algorithms, which both key exchange modes share.
            let provider = openobserve_tls::crypto_provider(true);
            let verifier = Arc::new(openobserve_tls::AcceptAnyCert(provider));
            channel.tls_config_with_verifier(ClientTlsConfig::new(), verifier)?
        } else {
            // Webpki roots rather than the OS store, so hosts without one still start.
            let mut tls = ClientTlsConfig::new().with_webpki_roots();
            if let Some(pem) = bundle {
                tls = tls.ca_certificate(Certificate::from_pem(pem));
            }
            channel.tls_config(tls)?
        };
    }
    Ok(channel.connect_lazy())
}

/// The bundle's PEM, or `None` when no path is set; read before any skip so a bad path always
/// fails.
fn read_ca_bundle(path: &str) -> anyhow::Result<Option<Vec<u8>>> {
    if path.is_empty() {
        return Ok(None);
    }
    let pem = std::fs::read(path)
        .map_err(|e| anyhow::anyhow!("Failed to read ZO_TRACING_TLS_CA_BUNDLE_PATH {path}: {e}"))?;
    let certs = CertificateDer::pem_slice_iter(&pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| anyhow::anyhow!("Invalid PEM in ZO_TRACING_TLS_CA_BUNDLE_PATH {path}: {e}"))?;
    if certs.is_empty() {
        anyhow::bail!("ZO_TRACING_TLS_CA_BUNDLE_PATH {path} holds no PEM certificate");
    }
    Ok(Some(pem))
}

fn log_otlp_tls_mode(skip_verify: bool, ca_bundle_path: &str) {
    if skip_verify {
        log::warn!(
            "ZO_TRACING_TLS_SKIP_VERIFY is on; OTLP trace export over https skips certificate checks"
        );
    } else if ca_bundle_path.is_empty() {
        log::info!(
            "OTLP trace export over https verifies server certificates; set ZO_TRACING_TLS_CA_BUNDLE_PATH to trust a private CA"
        );
    } else {
        log::info!(
            "OTLP trace export over https verifies server certificates and also trusts {ca_bundle_path}"
        );
    }
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};

    use rustls::pki_types::PrivateKeyDer;

    use super::*;

    fn install_provider() {
        let _ = rustls::crypto::CryptoProvider::install_default(
            openobserve_tls::crypto_provider(true).as_ref().clone(),
        );
    }

    /// HTTPS server on 127.0.0.1 with a self-signed certificate; returns its port and PEM.
    fn serve_self_signed() -> (u16, String) {
        let key = rcgen::generate_simple_self_signed(["127.0.0.1".to_string()]).unwrap();
        let der = PrivateKeyDer::try_from(key.signing_key.serialize_der()).unwrap();
        let server_cfg = Arc::new(
            rustls::ServerConfig::builder_with_provider(openobserve_tls::crypto_provider(true))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![key.cert.der().clone()], der)
                .unwrap(),
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for tcp in listener.incoming().take(3).flatten() {
                let conn = rustls::ServerConnection::new(server_cfg.clone()).unwrap();
                let mut tls = rustls::StreamOwned::new(conn, tcp);
                if tls.read(&mut [0u8; 1024]).is_ok() {
                    let ok = b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                    let _ = tls.write_all(ok);
                    tls.conn.send_close_notify();
                    let _ = tls.flush();
                }
            }
        });
        (port, key.cert.pem())
    }

    #[tokio::test]
    async fn otlp_http_client_verification() {
        install_provider();
        let (port, pem) = serve_self_signed();
        let bundle = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(bundle.path(), pem).unwrap();
        let bundle = bundle.path().to_str().unwrap();
        for (skip_verify, ca_bundle_path, accepted) in
            [(false, "", false), (true, "", true), (false, bundle, true)]
        {
            let client = otlp_http_client(skip_verify, ca_bundle_path).unwrap();
            let res = client
                .get(format!("https://127.0.0.1:{port}/"))
                .send()
                .await;
            let row = format!("skip_verify={skip_verify} ca={ca_bundle_path:?}: {res:?}");
            match res {
                Ok(_) => assert!(accepted, "{row}"),
                Err(e) => {
                    assert!(
                        !accepted && openobserve_tls::is_certificate_error(&e),
                        "{row}"
                    );
                    let chain = openobserve_tls::error_chain(&e);
                    assert!(chain.contains("invalid peer certificate"), "{row}: {chain}");
                }
            }
        }
    }

    #[tokio::test]
    async fn otlp_grpc_channel_schemes() {
        install_provider();
        let key = rcgen::generate_simple_self_signed(["127.0.0.1".to_string()]).unwrap();
        let bundle = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(bundle.path(), key.cert.pem()).unwrap();
        let bundle = bundle.path().to_str().unwrap();
        for (endpoint, skip_verify, ca_bundle_path, ok) in [
            ("https://127.0.0.1:4317", false, "", true),
            ("https://127.0.0.1:4317", true, "", true),
            ("https://127.0.0.1:4317", false, bundle, true),
            ("https://127.0.0.1:4317", true, "/nonexistent/ca.pem", false),
            ("http://127.0.0.1:4317", false, "", true),
        ] {
            let res = otlp_grpc_channel(endpoint, skip_verify, ca_bundle_path);
            assert_eq!(
                res.is_ok(),
                ok,
                "{endpoint} skip_verify={skip_verify} ca={ca_bundle_path:?}: {:?}",
                res.err()
            );
        }
        let channel = otlp_grpc_channel("https://127.0.0.1:4317", false, "").unwrap();
        let exporter = opentelemetry_otlp::SpanExporter::builder()
            .with_tonic()
            .with_channel(channel)
            .build();
        assert!(exporter.is_ok(), "{:?}", exporter.err());
    }
}
