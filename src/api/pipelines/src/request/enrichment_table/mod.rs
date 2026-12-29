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

use axum::{
    Json,
    extract::{Multipart, Path, Query},
    http::HeaderMap,
    response::Response,
};
use config::{
    SIZE_IN_MB,
    utils::{schema::format_stream_name, ssrf_guard::SsrfGuard},
};
use enrichment_data::enrichment_table::{extract_multipart, save_enrichment_data_as};
use hashbrown::HashMap;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// CreateEnrichmentTable

#[utoipa::path(
    post,
    path = "/{org_id}/enrichment_tables/{table_name}",
    context_path = "/api",
    tag = "Functions",
    operation_id = "CreateUpdateEnrichmentTable",
    summary = "Create or update enrichment table",
    description = "Creates a new enrichment table or updates existing table data for log enrichment",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("table_name" = String, Path, description = "Table name"),
        ("security_list" = Option<bool>, Query, description = "Record a threat-intel-named table as a Security list, so the list rules apply to it"),
    ),
    responses(
        (status = StatusCode::CREATED, description = "Saved enrichment table", body = MetaHttpResponse),
        (status = StatusCode::BAD_REQUEST, description = "Bad Request", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Enrichment Table", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create/update enrichment table", "category": "enrichment"}))
    )
)]
pub async fn save_enrichment_table(
    Path((org_id, table_name)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] openobserve_api_common::extractors::Headers(user_email): openobserve_api_common::extractors::Headers<openobserve_core::auth::UserEmail>,
    headers: HeaderMap,
    payload: Multipart,
) -> Response {
    let bad_req_msg = if org_id.trim().is_empty() {
        Some("Organization cannot be empty")
    } else if table_name.trim().is_empty() {
        Some("Table name cannot be empty")
    } else {
        None
    };

    if let Some(msg) = bad_req_msg {
        return MetaHttpResponse::bad_request(msg);
    }

    // Format the table name to normalize it (lowercase, replace special chars)
    let table_name = format_stream_name(table_name.trim().to_string());
    #[cfg(feature = "enterprise")]
    let authorized_existing = {
        let has_url_jobs =
            match db::enrichment_table::get_url_jobs_for_table(&org_id, &table_name).await {
                Ok(jobs) => !jobs.is_empty(),
                Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
            };
        let exists = match table_exists(&org_id, &table_name, has_url_jobs).await {
            Ok(exists) => exists,
            Err(res) => return res,
        };
        if let Err(res) = guard_intel_list(&org_id, &user_email.user_id, &table_name, exists).await
        {
            return res;
        }
        if let Some(refused) =
            upload_refusal(&org_id, &user_email.user_id, &table_name, exists).await
        {
            return refused;
        }
        Some(exists)
    };
    #[cfg(not(feature = "enterprise"))]
    let authorized_existing = None;

    // Reject if a URL enrichment already exists with this name
    // to prevent cross-type silent overwrite
    {
        use config::meta::stream::StreamType;
        use db::enrichment_table::get_url_jobs_for_table;
        use transform::enrichment::ENRICHMENT_TABLES;

        let key = format!("{org_id}/{}/{}", StreamType::EnrichmentTables, table_name);
        if ENRICHMENT_TABLES.contains_key(&key)
            && let Ok(jobs) = get_url_jobs_for_table(&org_id, &table_name).await
            && !jobs.is_empty()
        {
            return MetaHttpResponse::bad_request(format!(
                "Enrichment table [{table_name}] already exists as a URL enrichment. Use the URL enrichment API to update it."
            ));
        }
    }

    let content_type = headers.get("content-type");
    let content_length = match headers.get("content-length") {
        None => 0.0,
        Some(content_length) => {
            content_length
                .to_str()
                .unwrap_or("0")
                .parse::<f64>()
                .unwrap_or(0.0)
                / SIZE_IN_MB
        }
    };
    let cfg = config::get_config();
    log::debug!(
        "Enrichment table {} content length in mb: {}, max size in mb: {}",
        table_name,
        content_length,
        cfg.limit.enrichment_table_max_size
    );
    if content_length > cfg.limit.enrichment_table_max_size as f64 {
        return MetaHttpResponse::bad_request(format!(
            "exceeds allowed limit of {} mb",
            cfg.limit.enrichment_table_max_size
        ));
    }

    match content_type {
        Some(content_type)
            if content_type
                .to_str()
                .unwrap_or("")
                .starts_with("multipart/form-data") =>
        {
            let append_data = match query.get("append") {
                Some(append_data) => append_data.parse::<bool>().unwrap_or(false),
                None => false,
            };

            let security_list = match security_list_requested(&query, &table_name) {
                Ok(requested) => requested,
                Err(res) => return res,
            };

            // Extract multipart data using axum's Multipart
            match extract_multipart(payload, append_data).await {
                Ok(json_record) => {
                    // The rights were checked for the table as it was; the save re-checks it.
                    match save_enrichment_data_as(
                        &org_id,
                        &table_name,
                        json_record,
                        append_data,
                        authorized_existing,
                        security_list,
                    )
                    .await
                    {
                        Ok(resp) => resp,
                        Err(e) => MetaHttpResponse::internal_error(e.to_string()),
                    }
                }
                Err(e) => MetaHttpResponse::bad_request(e),
            }
        }
        _ => MetaHttpResponse::bad_request("Bad Request, content-type must be multipart/form-data"),
    }
}

// ============================================================================
// URL-based Enrichment Table Endpoints
// ============================================================================
//
// These endpoints provide asynchronous enrichment table population from public URLs.
// Unlike the file upload endpoint (save_enrichment_table), these endpoints:
//
// 1. Return immediately (202 Accepted) without blocking the HTTP thread
// 2. Process data in the background using MPSC event-driven architecture
// 3. Support files exceeding available RAM via streaming
// 4. Provide status polling for UI progress updates
// 5. Include retry logic for transient network failures
//
// This design was chosen over synchronous processing because:
// - File downloads can take minutes to hours for large files
// - Network issues require retry logic that's better handled asynchronously
// - Users need real-time feedback without keeping HTTP connections open
// - Background processing allows horizontal scaling across multiple ingesters

/// Request body for creating an enrichment table from a public URL.
///
/// The URL must point to a publicly accessible CSV file. Authentication-required
/// URLs (e.g., S3 presigned URLs with complex headers) are not currently supported.
///
/// The `append` behavior is controlled via query parameter, matching the file upload endpoint.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct EnrichmentTableUrlRequest {
    /// Public URL to the CSV file.
    ///
    /// Requirements:
    /// - Must start with http:// or https://
    /// - Must be publicly accessible (no authentication)
    /// - Should return CSV content-type (not enforced but recommended)
    /// - File can be any size - streaming handles large files efficiently
    pub url: String,

    /// Replace only the failed job's URL (optional, default: false)
    ///
    /// When true, only updates the failed job with the new URL while keeping
    /// all successful jobs unchanged. Useful for fixing typos or broken URLs
    /// without re-downloading working data sources.
    #[serde(default)]
    pub replace_failed: bool,
}

/// CreateEnrichmentTableFromUrl
#[utoipa::path(
    post,
    path = "/{org_id}/enrichment_tables/{table_name}/url",
    context_path = "/api",
    tag = "Functions",
    operation_id = "CreateEnrichmentTableFromUrl",
    summary = "Create enrichment table from URL",
    description = "Creates a new enrichment table by fetching CSV data from a public URL. The process runs asynchronously in the background.",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("table_name" = String, Path, description = "Table name"),
        ("append" = Option<bool>, Query, description = "Whether to append data to existing table (default: false)"),
        ("security_list" = Option<bool>, Query, description = "Record a threat-intel-named table as a Security list, so the list rules apply to it"),
    ),
    request_body(
        content = EnrichmentTableUrlRequest,
        description = "URL for the CSV file",
        content_type = "application/json"
    ),
    responses(
        (status = StatusCode::ACCEPTED, description = "Job created successfully", body = String),
        (status = StatusCode::BAD_REQUEST, description = "Bad Request", body = String),
        (status = StatusCode::INTERNAL_SERVER_ERROR, description = "Internal Server Error", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Enrichment Table", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create table from URL", "category": "enrichment"}))
    )
)]
pub async fn save_enrichment_table_from_url(
    Path((org_id, table_name)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    #[cfg(feature = "enterprise")] openobserve_api_common::extractors::Headers(user_email): openobserve_api_common::extractors::Headers<openobserve_core::auth::UserEmail>,
    Json(body): Json<EnrichmentTableUrlRequest>,
) -> Response {
    use config::meta::enrichment_table::{EnrichmentTableStatus, EnrichmentTableUrlJob};
    use db::enrichment_table::{get_url_jobs_for_table, save_url_jobs_as};
    use enrichment_data::enrichment_table::url_processor::trigger_url_job_processing;

    let request_body = body;

    // ===== PARSE QUERY PARAMETERS =====
    // Extract append_data from query parameter to match file upload endpoint consistency.
    // This keeps both endpoints (file upload and URL) using the same parameter pattern.
    // Also extract resume parameter to support resuming from last byte position on retry.
    // Also extract retry parameter to distinguish between retry (recreate all jobs) vs update (new
    // URL).
    let append_data = match query.get("append") {
        Some(append_str) => append_str.parse::<bool>().unwrap_or(false),
        None => false,
    };
    let resume = match query.get("resume") {
        Some(resume_str) => resume_str.parse::<bool>().unwrap_or(false),
        None => false,
    };
    let retry = match query.get("retry") {
        Some(retry_str) => retry_str.parse::<bool>().unwrap_or(false),
        None => false,
    };

    // Extract replace_failed from request body
    let replace_failed = request_body.replace_failed;
    let security_list =
        match security_list_requested(&query, &format_stream_name(table_name.trim().to_string())) {
            Ok(requested) => requested,
            Err(res) => return res,
        };

    // ===== INPUT VALIDATION =====
    // We validate all inputs before doing any database operations to fail fast
    // and provide clear error messages to users.

    if org_id.trim().is_empty() {
        return MetaHttpResponse::bad_request("Organization cannot be empty");
    }
    if table_name.trim().is_empty() {
        return MetaHttpResponse::bad_request("Table name cannot be empty");
    }
    // URL validation: Skip if retry mode (reprocessing existing URLs from DB).
    // In retry mode the frontend sends an empty URL since the backend already has
    // the URLs stored — we just need to re-trigger processing. For all other modes
    // a non-empty, valid URL is required.
    if !retry {
        if request_body.url.trim().is_empty() {
            return MetaHttpResponse::bad_request("URL cannot be empty");
        }

        if let Err(err_msg) = SsrfGuard::validate_url_with_config(&request_body.url) {
            return MetaHttpResponse::bad_request(err_msg);
        }
        #[cfg(not(feature = "enterprise"))]
        if config::meta::secret_refs::mentions_secrets(&request_body.url) {
            return MetaHttpResponse::bad_request(
                "A {{secrets.NAME}} reference in a URL needs the secret store",
            );
        }
    }

    // Format the table name to normalize it (lowercase, replace special chars)
    let table_name = format_stream_name(table_name.trim().to_string());
    if let Some(violation) = infra::file_list::stream_key_violation(
        &org_id,
        config::meta::stream::StreamType::EnrichmentTables,
        &table_name,
    ) {
        return MetaHttpResponse::bad_request(violation);
    }

    // ===== MULTI-URL SUPPORT: JOB STATUS VALIDATION =====
    // Fetch all existing jobs for this table
    let existing_jobs = match get_url_jobs_for_table(&org_id, &table_name).await {
        Ok(jobs) => jobs,
        Err(e) => {
            log::error!(
                "[ENRICHMENT::URL] Failed to fetch existing jobs for {}/{}: {}",
                org_id,
                table_name,
                e
            );
            return MetaHttpResponse::internal_error("Failed to check job status");
        }
    };
    #[cfg(feature = "enterprise")]
    let authorized_existing =
        match table_exists(&org_id, &table_name, !existing_jobs.is_empty()).await {
            Ok(exists) => exists,
            Err(res) => return res,
        };
    #[cfg(feature = "enterprise")]
    if let Err(res) = guard_intel_list(
        &org_id,
        &user_email.user_id,
        &table_name,
        authorized_existing,
    )
    .await
    {
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Some(refused) = upload_refusal(
        &org_id,
        &user_email.user_id,
        &table_name,
        authorized_existing,
    )
    .await
    {
        return refused;
    }

    // Reject if a file upload enrichment already exists with this name
    // to prevent cross-type silent overwrite. A file upload enrichment has
    // data in ENRICHMENT_TABLES but no URL jobs. If the table exists in the
    // cache but there are no URL jobs, it must be a file upload enrichment.
    {
        use config::meta::stream::StreamType;
        use transform::enrichment::ENRICHMENT_TABLES;

        let key = format!("{org_id}/{}/{}", StreamType::EnrichmentTables, table_name);
        if ENRICHMENT_TABLES.contains_key(&key) && existing_jobs.is_empty() {
            return MetaHttpResponse::bad_request(format!(
                "Enrichment table [{table_name}] already exists as a file upload enrichment. Use the file upload API to update it."
            ));
        }
    }

    // Check job statuses
    let has_processing = existing_jobs
        .iter()
        .any(|j| j.status == EnrichmentTableStatus::Processing);
    let has_failed = existing_jobs
        .iter()
        .any(|j| j.status == EnrichmentTableStatus::Failed);

    // RULE 1: Block ALL operations if any job is processing
    // Reason: Cannot safely write to table while another job is writing
    if has_processing {
        return MetaHttpResponse::bad_request(format!(
            "Cannot create new job: a job is currently processing for table {}/{}. Please wait for it to complete.",
            org_id, table_name
        ));
    }

    // RULE 2: Block APPEND (adding new URL) if any job has failed
    // Reason: Failed jobs indicate data integrity issues; user should resolve them first
    // Allow: retry (reload all), replace_failed (fix failed URL), or replace mode (start fresh)
    if append_data && has_failed && !retry && !replace_failed {
        return MetaHttpResponse::bad_request(format!(
            "Cannot add new URL: table {}/{} has failed jobs. Please reload, replace the failed URL, or use replace mode to start fresh.",
            org_id, table_name
        ));
    }

    // RULE 3: Block duplicate URL in append mode
    // Reason: Adding the same URL twice would create duplicate data in the table
    if append_data && existing_jobs.iter().any(|j| j.url == request_body.url) {
        return MetaHttpResponse::bad_request(format!(
            "URL already exists in table {}/{}. Cannot add the same URL again.",
            org_id, table_name
        ));
    }

    // RULE 4: Block creating a table that already exists
    // When append=false (default), the user is trying to create a new table.
    // Silently replacing an existing table is confusing and potentially destructive.
    // Allow only when the user explicitly intends to modify existing data:
    // append (add to existing), retry (re-run), resume (continue), replace_failed (fix URL).
    if !existing_jobs.is_empty() && !append_data && !retry && !resume && !replace_failed {
        return MetaHttpResponse::bad_request(format!(
            "Enrichment table {} already exists in organization {}",
            table_name, org_id
        ));
    }

    // ===== RETRY vs UPDATE vs RESUME LOGIC =====
    // Three scenarios:
    // 1. resume=true: Resume a specific failed job from last byte position
    // 2. retry=true: Retry all existing jobs from scratch (reset their state)
    // 3. Neither: Update mode - replace all jobs with this new URL

    // Update mode without append replaces the table's jobs, in the same transaction as the save.
    let replace_existing =
        !resume && !retry && !replace_failed && !append_data && !existing_jobs.is_empty();

    let jobs_to_save: Vec<EnrichmentTableUrlJob> = if resume {
        // ===== SCENARIO 1: RESUME =====
        // Find failed job with matching URL that supports Range requests
        let resumable_job = existing_jobs
            .iter()
            .find(|j| {
                j.status == EnrichmentTableStatus::Failed
                    && j.supports_range
                    && j.url == request_body.url
            })
            .cloned();

        if let Some(existing) = resumable_job {
            log::info!(
                "[ENRICHMENT::URL] Resuming job {} for {}/{} from byte {}",
                existing.id,
                org_id,
                table_name,
                existing.last_byte_position
            );
            let mut job = existing;
            job.status = EnrichmentTableStatus::Pending;
            job.error_message = None;
            job.updated_at = chrono::Utc::now().timestamp_micros();
            vec![job]
        } else {
            log::info!(
                "[ENRICHMENT::URL] No resumable job found, creating new job for {}/{}",
                org_id,
                table_name
            );
            vec![EnrichmentTableUrlJob::new(
                org_id.clone(),
                table_name.clone(),
                request_body.url.clone(),
                false, // retry from scratch, so don't append
            )]
        }
    } else if retry {
        // ===== SCENARIO 2: RETRY ALL JOBS =====
        // Reset all existing jobs to start from scratch
        // This preserves job IDs and created_at timestamps
        log::info!(
            "[ENRICHMENT::URL] Retry mode: resetting all {} job(s) for {}/{} to retry from scratch",
            existing_jobs.len(),
            org_id,
            table_name
        );

        existing_jobs
            .into_iter()
            .enumerate()
            .map(|(idx, mut job)| {
                // Reset job state to retry from beginning
                job.status = EnrichmentTableStatus::Pending;
                job.last_byte_position = 0;
                job.total_bytes_fetched = 0;
                job.total_records_processed = 0;
                job.retry_count = 0;
                job.error_message = None;
                // First job deletes+recreates table (replace mode)
                // Subsequent jobs append to the table
                job.append_data = idx > 0;
                job.updated_at = chrono::Utc::now().timestamp_micros();
                job
            })
            .collect()
    } else if replace_failed {
        // ===== SCENARIO 3: REPLACE FAILED URL ONLY =====
        // Replace only the failed job's URL while keeping successful jobs
        log::info!(
            "[ENRICHMENT::URL] Replace failed mode: updating failed job URL for {}/{}",
            org_id,
            table_name
        );

        // Find the failed job
        // Note: We block adding new URLs when a job has failed (see RULE 2 validation above),
        // so there should ideally be only one failed job at any given time. We find the first
        // failed job if multiple exist (which shouldn't happen in normal operation).
        let failed_job = existing_jobs
            .iter()
            .find(|j| j.status == EnrichmentTableStatus::Failed)
            .cloned();

        if let Some(mut job) = failed_job {
            // Update the failed job with new URL and reset its state
            job.url = request_body.url.clone();
            job.status = EnrichmentTableStatus::Pending;
            job.last_byte_position = 0;
            job.total_bytes_fetched = 0;
            job.total_records_processed = 0;
            job.retry_count = 0;
            job.error_message = None;
            job.updated_at = chrono::Utc::now().timestamp_micros();
            // Keep append_data as-is to maintain the original job order behavior

            vec![job]
        } else {
            return MetaHttpResponse::bad_request("No failed job found to replace");
        }
    } else {
        // ===== SCENARIO 4: UPDATE MODE =====
        // Replace all existing jobs with this new URL
        log::info!(
            "[ENRICHMENT::URL] Update mode: replacing all jobs with new URL for {}/{}",
            org_id,
            table_name
        );

        vec![EnrichmentTableUrlJob::new(
            org_id.clone(),
            table_name.clone(),
            request_body.url.clone(),
            append_data,
        )]
    };

    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";

    // ===== CHECK RANGE REQUEST SUPPORT & PERSIST JOBS =====
    // For each job, check Range support (if needed), then save them all to the database
    let mut jobs = Vec::with_capacity(jobs_to_save.len());
    for mut job in jobs_to_save {
        // Check Range support only for new jobs (not resume or retry)
        // Resume: already has cached value
        // Retry: already checked before, reuse the value
        if !resume && !retry {
            // The probe resolves the URL's refs, so the caller's use right is checked first.
            #[cfg(feature = "enterprise")]
            if let Err(e) =
                o2_enterprise::enterprise::secret_refs::enrichment_url::validate_unsaved(
                    &org_id,
                    user_id,
                    &table_name,
                    &job.url,
                )
                .await
            {
                return openobserve_core::http::secret_ref_response(e.as_str(), &e.to_string());
            }
            let supports_range = {
                use enrichment_data::enrichment_table::url_processor::check_range_support_for_url;
                match check_range_support_for_url(&job.url, &org_id, &table_name).await {
                    Ok(true) => {
                        log::info!(
                            "[ENRICHMENT::URL] URL {} supports Range requests - resume capability enabled",
                            job.url
                        );
                        true
                    }
                    Ok(false) => {
                        log::info!(
                            "[ENRICHMENT::URL] URL {} does not support Range requests - will use delete-and-retry on failure",
                            job.url
                        );
                        false
                    }
                    Err(e) => {
                        log::warn!(
                            "[ENRICHMENT::URL] Failed to check Range support for {}: {}. Assuming no support.",
                            job.url,
                            e
                        );
                        false
                    }
                }
            };
            job.supports_range = supports_range;
        }

        jobs.push(job);
    }

    // ===== PERSIST JOBS TO DATABASE =====
    // The probe above gives another request time to create or delete the list, so re-check it.
    #[cfg(feature = "enterprise")]
    let lock = match unchanged_list(&org_id, &table_name, authorized_existing).await {
        Ok(lock) => lock,
        Err(res) => return res,
    };
    let mut saved = save_url_jobs_as(user_id, &org_id, &table_name, &jobs, replace_existing).await;
    // The feed reads the marker when it runs, so it is recorded before the job is triggered.
    if saved.is_ok() && security_list {
        saved = enrichment_data::enrichment_table::list_marker::mark(&org_id, &table_name).await;
    }
    #[cfg(feature = "enterprise")]
    if let Some(lock) = lock {
        lock.release().await;
    }
    if let Err(e) = saved {
        #[cfg(feature = "enterprise")]
        if let Some(code) = e.downcast_ref::<o2_enterprise::enterprise::secret_store::SecretError>()
        {
            return openobserve_core::http::secret_ref_response(code.as_str(), &code.to_string());
        }
        log::error!(
            "[ENRICHMENT::URL] Failed to save jobs for {}/{}: {}",
            org_id,
            table_name,
            e
        );
        return MetaHttpResponse::internal_error("Failed to save job");
    }
    let saved_job_count = jobs.len();
    for job in &jobs {
        log::info!(
            "[ENRICHMENT::URL] Saved job {} for {}/{} (URL: {})",
            job.id,
            org_id,
            table_name,
            job.url
        );
    }

    // ===== TRIGGER BACKGROUND PROCESSING =====
    // Send MPSC event to background processor to process all pending jobs for this table.
    // The processor will pick up all pending jobs and process them sequentially.
    if let Err(e) = trigger_url_job_processing(org_id.clone(), table_name.clone()) {
        log::error!(
            "[ENRICHMENT::URL] Failed to trigger job processing for {}/{}: {}",
            org_id,
            table_name,
            e
        );
        return MetaHttpResponse::internal_error("Failed to trigger job processing");
    }

    log::info!(
        "[ENRICHMENT::URL] Created and triggered {} job(s) for {}/{}",
        saved_job_count,
        org_id,
        table_name
    );

    // ===== SUCCESS RESPONSE =====
    // Return 202 Accepted (not 200 OK or 201 Created) because:
    // - The job is accepted but not yet processed
    // - Processing happens asynchronously in the background
    // - Final outcome (success/failure) is unknown at this point
    // - Client should poll the status endpoint for progress
    MetaHttpResponse::json(serde_json::json!({
        "message": "Enrichment table job created successfully",
        "org_id": org_id,
        "table_name": table_name,
        "status": "pending"
    }))
}

pub async fn get_all_enrichment_table_statuses(
    Path(org_id): Path<String>,
    openobserve_api_common::extractors::Headers(_user_email): openobserve_api_common::extractors::Headers<
        openobserve_core::auth::UserEmail,
    >,
) -> Response {
    use db::enrichment_table::list_url_jobs;

    // ===== INPUT VALIDATION =====
    if org_id.trim().is_empty() {
        return MetaHttpResponse::bad_request("Organization cannot be empty");
    }

    // ===== OPENFGA PERMISSION CHECK (ENTERPRISE) =====
    // Get list of enrichment tables the user has permission to access.
    // This follows the same pattern as stream list endpoint.
    #[cfg(feature = "enterprise")]
    let permitted_tables: Option<Vec<String>> = {
        use o2_openfga::meta::mapping::OFGA_MODELS;

        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &_user_email.user_id,
            "GET",
            OFGA_MODELS
                .get("enrichment_tables")
                .map_or("enrichment_tables", |model| model.key),
        )
        .await
        {
            Ok(table_list) => table_list,
            Err(e) => {
                return openobserve_core::authz::unavailable::list_error_response(&e);
            }
        }
    };

    #[cfg(not(feature = "enterprise"))]
    let permitted_tables: Option<Vec<String>> = None;

    // One list call, so the write check never loops per table; it ignores `list_only_permitted`
    // because a reader must never see the literal URL.
    #[cfg(feature = "enterprise")]
    let writable_tables: Option<Vec<String>> = {
        use o2_openfga::meta::mapping::OFGA_MODELS;

        match db::authz::list_permitted_objects(
            &org_id,
            &_user_email.user_id,
            "PUT",
            OFGA_MODELS
                .get("enrichment_tables")
                .map_or("enrichment_tables", |model| model.key),
        )
        .await
        {
            Ok(table_list) => table_list,
            Err(e) => {
                return openobserve_core::authz::unavailable::list_error_response(&e);
            }
        }
    };
    #[cfg(not(feature = "enterprise"))]
    let writable_tables: Option<Vec<String>> = None;

    // ===== FETCH ALL URL JOBS FOR THIS ORG =====
    // This returns all URL-based enrichment table jobs in a single query.
    // Much more efficient than N separate queries for N tables.
    // Frontend can then map table names to their job status locally.
    match list_url_jobs(&org_id).await {
        Ok(jobs) => {
            // ===== FILTER BY OPENFGA PERMISSIONS =====
            // Filter jobs based on user permissions, following the same pattern
            // as stream::get_streams() function.
            let filtered_jobs = if let Some(permitted) = permitted_tables {
                // Check if user has access to all enrichment tables
                let all_tables_key = format!("enrichment_table:_all_{}", org_id);
                if permitted.contains(&all_tables_key) {
                    // User has wildcard access to all tables
                    jobs
                } else {
                    // Filter to only tables the user has explicit permission for
                    jobs.into_iter()
                        .filter(|job| {
                            permitted.contains(&format!("enrichment_table:{}", job.table_name))
                        })
                        .collect::<Vec<_>>()
                }
            } else {
                // No OpenFGA filtering (non-enterprise or permission check disabled)
                jobs
            };

            // Convert Vec<Job> to HashMap<table_name, Vec<Job>> for multi-URL support
            // Group jobs by table_name
            let mut job_map: HashMap<
                String,
                Vec<config::meta::enrichment_table::EnrichmentTableUrlJob>,
            > = HashMap::new();

            for mut job in filtered_jobs {
                if !may_write(writable_tables.as_deref(), &org_id, &job.table_name) {
                    job.url = reader_url(&job.url);
                }
                job_map
                    .entry(job.table_name.clone())
                    .or_insert_with(Vec::new)
                    .push(job);
            }

            MetaHttpResponse::json(job_map)
        }
        Err(e) => {
            log::error!(
                "[ENRICHMENT::URL] Failed to list URL jobs for org {}: {}",
                org_id,
                e
            );
            MetaHttpResponse::internal_error("Failed to retrieve enrichment table statuses")
        }
    }
}

/// The `security_list` flag the Security pages send, refused on a table without an intel name.
fn security_list_requested(
    query: &HashMap<String, String>,
    table_name: &str,
) -> Result<bool, Response> {
    let requested = query
        .get("security_list")
        .is_some_and(|v| v.parse::<bool>().unwrap_or(false));
    if requested && !enrichment_data::enrichment_table::write_lock::is_guarded(table_name) {
        return Err(MetaHttpResponse::bad_request(format!(
            "{table_name} is not a threat-intel list name"
        )));
    }
    Ok(requested)
}

/// Whether the writable list (`None`: no RBAC filter) covers `table`.
fn may_write(writable: Option<&[String]>, org_id: &str, table: &str) -> bool {
    writable.is_none_or(|tables| {
        tables.contains(&format!("enrichment_table:_all_{org_id}"))
            || tables.contains(&format!("enrichment_table:{table}"))
    })
}

/// A job URL as a reader without the write right sees it: the origin and the names of its refs,
/// never the literal path, query or username.
fn reader_url(url: &str) -> String {
    // The fetcher's parser decides where the path starts (`\` too), so the origin comes from it.
    let origin = match url::Url::parse(url).map(|parsed| parsed.origin()) {
        Ok(origin @ url::Origin::Tuple(..)) => origin.ascii_serialization(),
        _ => String::new(),
    };
    let names: Vec<String> = config::meta::secret_refs::parse_refs(url)
        .unwrap_or_default()
        .into_iter()
        .map(|token| format!("{{{{secrets.{}}}}}", token.name))
        .collect();
    if names.is_empty() {
        origin
    } else {
        format!("{origin} ({})", names.join(", "))
    }
}

/// Refuses creating or editing a threat-intel list without its Security grant, naming which.
#[cfg(feature = "enterprise")]
async fn guard_intel_list(
    org_id: &str,
    user_id: &str,
    table_name: &str,
    exists: bool,
) -> Result<(), Response> {
    use o2_enterprise::enterprise::security::intel::ListChange;

    if !o2_enterprise::enterprise::security::intel::is_intel_list(table_name) {
        return Ok(());
    }
    let change = if exists {
        ListChange::Edit
    } else {
        ListChange::Create
    };
    openobserve_core::authz::unavailable::require_permission(
        openobserve_core::security::try_intel_list_write_allowed(
            org_id,
            user_id,
            table_name,
            change.method(),
        )
        .await,
        change.refusal(),
    )
}

/// A table with URL jobs exists before its first download lands any data.
#[cfg(feature = "enterprise")]
async fn table_exists(
    org_id: &str,
    table_name: &str,
    has_url_jobs: bool,
) -> Result<bool, Response> {
    if has_url_jobs {
        return Ok(true);
    }
    match infra::schema::get(
        org_id,
        table_name,
        config::meta::stream::StreamType::EnrichmentTables,
    )
    .await
    {
        Ok(schema) => Ok(!schema.fields().is_empty()),
        Err(e) => Err(MetaHttpResponse::internal_error(e.to_string())),
    }
}

/// Refuses an upload unless the caller may edit the stored table, or create one when none exists.
#[cfg(feature = "enterprise")]
async fn upload_refusal(
    org_id: &str,
    user_id: &str,
    table_name: &str,
    exists: bool,
) -> Option<Response> {
    use crate::request::{Target, allowed};

    let (target, method) = if exists {
        (Target::One(table_name), "PUT")
    } else {
        (Target::All, "POST")
    };
    openobserve_core::authz::unavailable::require_permission(
        allowed(org_id, user_id, "enrichment_tables", target, method).await,
        "Unauthorized Access",
    )
    .err()
}

/// The lock a list's job save holds, once the list still exists as it did when authorized.
#[cfg(feature = "enterprise")]
async fn unchanged_list(
    org_id: &str,
    table_name: &str,
    authorized_existing: bool,
) -> Result<Option<enrichment_data::enrichment_table::write_lock::TableWriteLock>, Response> {
    use enrichment_data::enrichment_table::{table_exists_now, write_lock::TableWriteLock};

    if !o2_enterprise::enterprise::security::intel::is_intel_list(table_name) {
        return Ok(None);
    }
    let wait = std::time::Duration::from_secs(30);
    let lock = TableWriteLock::acquire_within(org_id, table_name, wait)
        .await
        .map_err(|e| {
            MetaHttpResponse::service_unavailable(format!(
                "Threat-intel list {table_name} is being written, try again: {e}"
            ))
        })?;
    let changed = match table_exists_now(org_id, table_name).await {
        Ok(exists) => (exists != authorized_existing).then(|| {
            MetaHttpResponse::conflict(format!(
                "Threat-intel list {table_name} was created or deleted while this request was \
                 checked; nothing was saved, send it again"
            ))
        }),
        Err(e) => Some(MetaHttpResponse::service_unavailable(format!(
            "Threat-intel list {table_name} could not be checked, so nothing was saved: {e}"
        ))),
    };
    match changed {
        None => Ok(Some(lock)),
        Some(res) => {
            lock.release().await;
            Err(res)
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_reader_without_the_write_right_sees_only_the_origin_and_ref_names() {
        use super::reader_url;
        assert_eq!(
            reader_url("https://u:pw@data.example.com:8443/p/{{secrets.PATH}}?k={{secrets.KEY}}"),
            "https://data.example.com:8443 ({{secrets.PATH}}, {{secrets.KEY}})"
        );
        assert_eq!(
            reader_url("https://data.example.com/export.csv?sig=literal-sig-77"),
            "https://data.example.com"
        );
        let shown = reader_url("https://data.example.com/{{secrets.KEY}}/private-path?x=1");
        assert!(!shown.contains("private-path"), "{shown}");
        assert!(!reader_url("not a url literal-77").contains("literal-77"));
        let shown = reader_url("https://data.example.com\\private-path/{{secrets.KEY}}");
        assert_eq!(shown, "https://data.example.com ({{secrets.KEY}})");
    }

    #[test]
    fn the_write_right_is_read_from_one_list() {
        use super::may_write;
        let one = ["enrichment_table:geo".to_string()];
        assert!(may_write(Some(&one), "acme", "geo"));
        assert!(!may_write(Some(&one), "acme", "ips"));
        let all = ["enrichment_table:_all_acme".to_string()];
        assert!(may_write(Some(&all), "acme", "ips"));
        assert!(may_write(None, "acme", "ips"), "no RBAC filter");
    }

    use super::*;

    #[test]
    fn test_url_policy_accepts_public_urls() {
        for url in [
            "http://example.com/data.csv",
            "https://example.com/data.csv",
            "http://8.8.8.8/data.csv",
        ] {
            assert!(SsrfGuard::validate_url_with_config(url).is_ok(), "{url}");
        }
    }

    #[test]
    fn test_url_policy_rejects_internal_and_reserved_urls() {
        for url in [
            "ftp://example.com/data.csv",
            "file:///etc/passwd",
            "http://localhost/data.csv",
            "http://127.0.0.1/data.csv",
            "http://10.0.0.1/data.csv",
            "http://172.16.0.1/data.csv",
            "http://192.168.1.1/data.csv",
            "http://169.254.169.254/latest/meta-data/",
            "http://0.0.0.0/",
            "http://0.1.2.3/",
            "http://100.64.0.1/data.csv",
            "http://100.100.100.200/data.csv",
            "http://192.0.0.1/data.csv",
            "http://198.18.0.1/data.csv",
            "http://240.0.0.1/data.csv",
            "http://[::1]/data.csv",
            "http://[::ffff:127.0.0.1]/data.csv",
            "http://[fc00::1]/data.csv",
            "http://[fe80::1]/data.csv",
            "http://[64:ff9b::7f00:1]/data.csv",
            "http://[64:ff9b::a9fe:a9fe]/data.csv",
            "http://[2002:a9fe:a9fe::1]/data.csv",
        ] {
            assert!(SsrfGuard::validate_url_with_config(url).is_err(), "{url}");
        }
    }

    #[cfg(feature = "enterprise")]
    mod upload_rights {
        use arrow_schema::{DataType, Field, Schema};
        use axum::http::StatusCode;
        use config::meta::stream::StreamType;
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache, insert_latest};

        use super::super::{table_exists, upload_refusal};
        use crate::request::{Target, tests::grant};

        /// The meta store CI configures through `ZO_META_STORE`, migrated once per binary.
        async fn meta_store() -> bool {
            static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
            if std::env::var("ZO_META_STORE").is_err() {
                eprintln!("skipped: needs ZO_META_STORE");
                return false;
            }
            ONCE.get_or_init(|| async {
                infra::db_init().await.unwrap();
                infra::table::migrate().await.unwrap();
            })
            .await;
            true
        }

        /// One caller who may only create tables and one who may only edit `table`.
        fn creator_and_editor(table: &str) -> (String, String) {
            let creator = format!("{}@example.com", config::ider::ksuid());
            grant(&creator, &[("enrichment_tables", Target::All, "POST")]);
            let editor = format!("{}@example.com", config::ider::ksuid());
            grant(&editor, &[("enrichment_tables", Target::One(table), "PUT")]);
            (creator, editor)
        }

        fn status(refusal: Option<axum::response::Response>) -> Option<StatusCode> {
            refusal.map(|resp| resp.status())
        }

        /// The refusal the upload handler gives, which judges existence before the rights.
        async fn refusal(
            org: &str,
            user: &str,
            table: &str,
            has_url_jobs: bool,
        ) -> Option<axum::response::Response> {
            let exists = table_exists(org, table, has_url_jobs).await.ok().unwrap();
            upload_refusal(org, user, table, exists).await
        }

        #[tokio::test]
        async fn uploading_to_a_stored_table_needs_its_edit_right() {
            let schema = Schema::new(vec![Field::new("k", DataType::Utf8, true)]);
            insert_latest(
                &mut *STREAM_SCHEMAS_LATEST.write().await,
                format!("ur_org1/{}/ur_stored", StreamType::EnrichmentTables),
                SchemaCache::new(schema),
            );
            let (creator, editor) = creator_and_editor("ur_stored");
            assert_eq!(
                status(refusal("ur_org1", &creator, "ur_stored", false).await),
                Some(StatusCode::FORBIDDEN)
            );
            assert_eq!(
                status(refusal("ur_org1", &editor, "ur_stored", false).await),
                None
            );
        }

        #[tokio::test]
        async fn a_url_table_without_data_yet_is_a_stored_table() {
            let (creator, editor) = creator_and_editor("ur_url_only");
            assert_eq!(
                status(refusal("ur_org2", &creator, "ur_url_only", true).await),
                Some(StatusCode::FORBIDDEN)
            );
            assert_eq!(
                status(refusal("ur_org2", &editor, "ur_url_only", true).await),
                None
            );
        }

        #[tokio::test]
        async fn creating_a_new_table_needs_the_org_create_right() {
            if !meta_store().await {
                return;
            }
            let (creator, editor) = creator_and_editor("ur_new");
            assert_eq!(
                status(refusal("ur_org3", &creator, "ur_new", false).await),
                None
            );
            assert_eq!(
                status(refusal("ur_org3", &editor, "ur_new", false).await),
                Some(StatusCode::FORBIDDEN)
            );
        }
    }
}
