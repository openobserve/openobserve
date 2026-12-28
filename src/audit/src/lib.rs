// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

#![cfg(feature = "enterprise")]

use std::sync::{Arc, OnceLock};

use async_trait::async_trait;
use config::{META_ORG_ID, spawn_pausable_job};
use o2_enterprise::enterprise::common::auditor;
pub use o2_enterprise::enterprise::common::auditor::{
    Change, ChangeCapture, Pending, buffered_len, capture_changes, record_change,
};
use proto::cluster_rpc;

#[async_trait]
pub trait AuditPublisher: Send + Sync + 'static {
    /// Sends `request` to the destinations `pending` names; a retry names only those it missed.
    async fn publish(
        &self,
        request: cluster_rpc::IngestionRequest,
        pending: Pending,
    ) -> Result<cluster_rpc::IngestionResponse, anyhow::Error>;

    /// Waits for writes `publish` left running, so a flush has sent everything when it returns.
    async fn wait_for_pending(&self) {}
}

static AUDIT_PUBLISHER: OnceLock<Arc<dyn AuditPublisher>> = OnceLock::new();

pub fn set_audit_publisher(
    publisher: Arc<dyn AuditPublisher>,
) -> Result<(), Arc<dyn AuditPublisher>> {
    AUDIT_PUBLISHER.set(publisher)
}

async fn publish_audit(
    request: cluster_rpc::IngestionRequest,
    pending: Pending,
) -> Result<cluster_rpc::IngestionResponse, anyhow::Error> {
    let publisher = AUDIT_PUBLISHER
        .get()
        .ok_or_else(|| anyhow::anyhow!("audit publisher is not initialized"))?;
    publisher.publish(request, pending).await
}

/// Buffers `message`; the publisher sends it with the next full batch or interval.
pub async fn audit(message: auditor::AuditMessage) {
    auditor::enqueue(message).await;
}

#[allow(clippy::too_many_arguments)]
pub async fn report_http(
    user_id: String,
    org_id: String,
    trace_id: String,
    code: u16,
    error_message: Option<String>,
    http_method: String,
    http_path: String,
    http_query_params: String,
    req_body: String,
) {
    report_with_protocol(
        auditor::Protocol::Http,
        user_id,
        org_id,
        trace_id,
        code,
        error_message,
        http_method,
        http_path,
        http_query_params,
        req_body,
    )
    .await;
}

#[allow(clippy::too_many_arguments)]
pub async fn report_with_protocol(
    protocol: auditor::Protocol,
    user_id: String,
    org_id: String,
    trace_id: String,
    code: u16,
    error_message: Option<String>,
    http_method: String,
    http_path: String,
    http_query_params: String,
    req_body: String,
) {
    use o2_enterprise::enterprise::common::{
        auditor::{AuditMessage, ResponseMeta},
        config::get_config,
    };

    if get_config().common.audit_enabled {
        audit(AuditMessage {
            login_ip: None,
            user_agent: None,
            user_email: user_id,
            org_id,
            _timestamp: config::utils::time::now_micros(),
            protocol,
            response_meta: ResponseMeta {
                http_method,
                http_path,
                http_query_params,
                http_body: req_body,
                http_response_code: code,
                error_msg: error_message,
                trace_id: Some(trace_id),
            },
            delegated: None,
            mobile: None,
            fleet_id: None,
            target: None,
            v2: Default::default(),
        })
        .await;
    }
}

pub async fn flush() {
    auditor::flush_audit(META_ORG_ID, publish_audit).await;
    if let Some(publisher) = AUDIT_PUBLISHER.get() {
        publisher.wait_for_pending().await;
    }
}

pub fn run_publish_job() -> Option<tokio::task::JoinHandle<()>> {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    if !cfg.common.audit_enabled {
        return None;
    }
    if cfg.common.audit_reporting_mode != "local"
        && (cfg.common.audit_reporting_url.is_empty()
            || cfg.common.audit_reporting_creds.is_empty())
    {
        log::warn!(
            "[AUDIT-REPORTING] O2_AUDIT_REPORTING_URL or O2_AUDIT_REPORTING_CREDS is empty, so audit rows are not sent to the remote URL"
        );
    }
    tokio::spawn(auditor::run_publisher(META_ORG_ID, publish_audit));

    Some(spawn_pausable_job!(
        "audit_publish",
        cfg.common.audit_publish_interval,
        {
            log::debug!("Audit ingestion loop running");
            auditor::publish_existing_audits(META_ORG_ID, publish_audit).await;
        },
        pause_if: cfg.common.audit_publish_interval == 0
            || !o2_enterprise::enterprise::common::config::get_config()
                .common
                .audit_enabled
    ))
}
