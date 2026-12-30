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

use std::{collections::HashSet, future::Future, io::Error};

use arrow_schema::{DataType, Field, Schema};
use axum::{http, response::Response as HttpResponse};
use chrono::{TimeZone, Timelike, Utc};
use common::meta::{
    authz::Authz,
    http::HttpResponse as MetaHttpResponse,
    stream::{FieldUpdate, Stream, StreamCreate, StreamSchema},
};
#[cfg(feature = "enterprise")]
use config::meta::stream::{PatternAssociation, UpdateSettingsWrapper};
use config::{
    ALL_VALUES_COL_NAME, META_ORG_ID, SIZE_IN_MB, TIMESTAMP_COL_NAME, get_config,
    is_local_disk_storage,
    meta::{
        promql,
        promql::get_metadata_from_schema as get_prom_metadata_from_schema,
        self_reporting::{
            ai_chat::is_protected_ai_chat_stream,
            usage::{AUDIT_STREAM, is_system_stream},
        },
        stream::{
            DistinctField, PartitionTimeLevel, StreamField, StreamSettings, StreamStats,
            StreamType, TimeRange, UpdateStreamSettings,
        },
    },
    utils::{
        flatten::format_label_name,
        json,
        time::now_micros,
        util::{get_distinct_stream_name, get_trace_time_index_stream_name},
    },
};
#[cfg(feature = "enterprise")]
use db::re_pattern::process_association_changes;
use db::{self, distinct_values, enrichment_table};
use hashbrown::HashMap;
#[cfg(feature = "enterprise")]
use infra::table::re_pattern_stream_map::search_association_changes_conflict;
use infra::{
    cache::stats,
    schema::{
        STREAM_RECORD_ID_GENERATOR, STREAM_SCHEMAS, STREAM_SCHEMAS_LATEST,
        get_partition_time_level, get_stream_setting_dynamic_partition, unwrap_stream_created_at,
        unwrap_stream_is_derived, unwrap_stream_settings,
    },
    table::distinct_values::{DistinctFieldRecord, OriginType, check_field_use},
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::re_patterns::{PATTERN_MANAGER, get_pattern_manager};

const LOCAL: &str = "disk";
const S3: &str = "s3";

pub async fn get_stream(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) -> Option<Stream> {
    let schema = infra::schema::get(org_id, stream_name, stream_type)
        .await
        .unwrap();

    if schema != Schema::empty() {
        let mut stats = stats::get_stream_stats(org_id, stream_name, stream_type);
        transform_stats(&mut stats, org_id, stream_name, stream_type).await;
        Some(stream_res(
            org_id,
            stream_name,
            stream_type,
            schema,
            Some(stats),
        ))
    } else {
        None
    }
}

pub async fn get_streams(
    org_id: &str,
    stream_type: Option<StreamType>,
    fetch_schema: bool,
    permitted_streams: Option<Vec<String>>,
) -> Vec<Stream> {
    try_get_streams(org_id, stream_type, fetch_schema, permitted_streams)
        .await
        .unwrap_or_default()
}

/// Like [`get_streams`] but reports a failed schema listing instead of returning an empty list.
pub async fn try_get_streams(
    org_id: &str,
    stream_type: Option<StreamType>,
    fetch_schema: bool,
    permitted_streams: Option<Vec<String>>,
) -> Result<Vec<Stream>, anyhow::Error> {
    let mut indices = db::schema::list(org_id, stream_type, fetch_schema).await?;
    // before the grant filter, or a caller who may read only the plain name would still see it
    drop_metadata_only_streams(&mut indices);

    let filtered_indices = match permitted_streams {
        Some(permitted) => {
            let grants: HashSet<&str> = permitted.iter().map(String::as_str).collect();
            indices
                .into_iter()
                .filter(|loc| {
                    is_stream_permitted(&grants, org_id, loc.stream_type, &loc.stream_name)
                })
                .collect::<Vec<_>>()
        }
        None => indices,
    };
    let mut indices_res = Vec::with_capacity(filtered_indices.len());
    for stream_loc in filtered_indices {
        let mut stats = stats::get_stream_stats(
            org_id,
            stream_loc.stream_name.as_str(),
            stream_loc.stream_type,
        );
        if stats.eq(&StreamStats::default())
            && stream_loc.stream_type != StreamType::EnrichmentTables
        {
            indices_res.push(stream_res(
                org_id,
                stream_loc.stream_name.as_str(),
                stream_loc.stream_type,
                stream_loc.schema,
                None,
            ));
        } else {
            transform_stats(
                &mut stats,
                org_id,
                stream_loc.stream_name.as_str(),
                stream_loc.stream_type,
            )
            .await;
            indices_res.push(stream_res(
                org_id,
                stream_loc.stream_name.as_str(),
                stream_loc.stream_type,
                stream_loc.schema,
                Some(stats),
            ));
        }
    }
    Ok(indices_res)
}

/// Drops metrics streams that hold only the metadata of a family whose rows are in suffixed ones.
pub fn drop_metadata_only_streams(streams: &mut Vec<StreamSchema>) {
    let metrics: HashSet<String> = streams
        .iter()
        .filter(|s| s.stream_type == StreamType::Metrics)
        .map(|s| s.stream_name.clone())
        .collect();
    streams.retain(|s| {
        s.stream_type != StreamType::Metrics
            || s.has_fields
            || !promql::CLASSIC_HISTOGRAM_SUFFIXES
                .iter()
                .any(|suffix| metrics.contains(&format!("{}{suffix}", s.stream_name)))
    });
}

pub fn stream_res(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    schema: Schema,
    stats: Option<StreamStats>,
) -> Stream {
    let storage_type = if is_local_disk_storage() { LOCAL } else { S3 };
    let mappings = schema
        .fields()
        .iter()
        .map(|field| StreamField {
            r#type: field.data_type().to_string(),
            name: field.name().to_string(),
        })
        .collect::<Vec<_>>();

    let mut stats = stats.unwrap_or_default();
    stats.created_at = unwrap_stream_created_at(&schema).unwrap_or_default();

    let mut stored_meta = (stream_type == StreamType::Metrics)
        .then(|| get_prom_metadata_from_schema(&schema))
        .flatten();
    let family_meta = stored_meta.take_if(|meta| meta.is_family_of(stream_name));
    let metrics_meta = if stream_type == StreamType::Metrics {
        let mut meta = stored_meta.unwrap_or_else(|| promql::Metadata {
            metric_type: promql::MetricType::Empty,
            metric_family_name: stream_name.to_string(),
            help: stream_name.to_string(),
            unit: "".to_string(),
        });
        if meta.metric_type == promql::MetricType::Empty
            && (stream_name.ends_with("_bucket")
                || stream_name.ends_with("_sum")
                || stream_name.ends_with("_count"))
        {
            meta.metric_type = promql::MetricType::Counter;
        }
        Some(meta)
    } else {
        None
    };

    let mut settings = unwrap_stream_settings(&schema).unwrap_or_default();
    // what the UI needs is the switch in effect, a stream without its own value follows the env
    if stream_type.support_dynamic_partition() {
        settings.partition_time_level.dynamic = Some(get_stream_setting_dynamic_partition(
            stream_type,
            Some(&settings),
        ));
    }

    #[cfg(not(feature = "enterprise"))]
    let pattern_associations = vec![];
    // because this fn cannot be async, we cannot await on initializing the pattern
    // manager. So instead we do it in best-effort-way, where if it is already initialized,
    // we get the patterns, otherwise report them as empty
    #[cfg(feature = "enterprise")]
    let pattern_associations = match PATTERN_MANAGER.get() {
        Some(m) => m.get_associations(org_id, stream_type, stream_name),
        None => vec![],
    };
    let is_derived = unwrap_stream_is_derived(&schema);

    Stream {
        name: stream_name.to_string(),
        storage_type: storage_type.to_string(),
        stream_type,
        total_fields: mappings.len(),
        schema: mappings,
        uds_schema: vec![],
        stats,
        settings,
        metrics_meta,
        family_meta,
        pattern_associations,
        is_derived,
        is_internal: is_system_stream(org_id, stream_name),
        inherited_retention_days: None,
    }
}

pub async fn create_stream(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    mut stream: StreamCreate,
) -> Result<HttpResponse, Error> {
    // The AI chat-events stream is created and written only by server-side
    // chat persistence, in every edition.
    if is_protected_ai_chat_stream(stream_name) {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            format!("stream name '{stream_name}' is reserved and cannot be created"),
        ));
    }
    if let Some(violation) =
        infra::file_list::stream_key_violation(org_id, stream_type, stream_name)
    {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            violation,
        ));
    }
    if let Some(message) = negative_setting_message([
        ("data_retention", Some(stream.settings.data_retention)),
        ("max_query_range", Some(stream.settings.max_query_range)),
        ("flatten_level", stream.settings.flatten_level),
    ]) {
        return Ok(MetaHttpResponse::bad_request(message));
    }

    // check if the stream already exists
    let schema = match infra::schema::get(org_id, stream_name, stream_type).await {
        Ok(schema) => schema,
        Err(e) => {
            return Ok(MetaHttpResponse::error_with_header(
                http::StatusCode::INTERNAL_SERVER_ERROR,
                format!("error in getting schema: {e}"),
            ));
        }
    };
    if !schema.fields().is_empty() {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            "stream already exists",
        ));
    }
    if db::compact::retention::is_deleting_stream(org_id, stream_type, stream_name, None) {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            format!("stream [{stream_name}] is being deleted"),
        ));
    }

    // create the stream
    let mut fields = Vec::with_capacity(stream.fields.len() + 1);
    let schema = std::mem::take(&mut stream.fields);
    let mut has_timestamp = false;
    for f in schema {
        let Ok(data_type) = f.r#type.parse::<DataType>() else {
            return Ok(MetaHttpResponse::error_with_header(
                http::StatusCode::BAD_REQUEST,
                format!("invalid data type: {}", f.r#type),
            ));
        };
        let name = format_label_name(&f.name);
        if name == TIMESTAMP_COL_NAME {
            has_timestamp = true;
        }
        fields.push(arrow_schema::Field::new(name, data_type, true));
    }
    // add timestamp field if not exists
    if !has_timestamp {
        fields.push(arrow_schema::Field::new(
            TIMESTAMP_COL_NAME,
            DataType::Int64,
            false,
        ));
    }
    let schema = Schema::new(fields);
    let min_ts = now_micros();
    let new_schema =
        match infra::schema::merge(org_id, stream_name, stream_type, &schema, Some(min_ts)).await {
            Ok(Some((s, _))) => s,
            Ok(None) => {
                return Ok(MetaHttpResponse::error_with_header(
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    "error in creating stream: created schema is empty",
                ));
            }
            Err(e) => {
                return Ok(MetaHttpResponse::error_with_header(
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    format!("error in creating stream: {e}"),
                ));
            }
        };

    // check if UDS is enabled, then need add the fields to UDS
    let cfg = get_config();
    if cfg.common.allow_user_defined_schemas {
        stream.settings.defined_schema_fields.extend(
            new_schema
                .fields()
                .iter()
                .filter_map(|f| {
                    if f.name() == TIMESTAMP_COL_NAME {
                        None
                    } else {
                        Some(f.name().to_string())
                    }
                })
                .collect::<Vec<_>>(),
        );
    }

    // the level of a day is only ever written from the next day on, a body could rewrite the past
    stream.settings.partition_time_level = Default::default();

    // create the stream settings
    let resp = save_stream_settings(org_id, stream_name, stream_type, stream.settings).await?;
    if resp.status() == http::StatusCode::OK {
        Ok(MetaHttpResponse::ok("stream created"))
    } else {
        Ok(resp)
    }
}

#[tracing::instrument(skip(settings))]
pub async fn save_stream_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    settings: StreamSettings,
) -> Result<HttpResponse, Error> {
    let saved = match schema::save_stream_settings(org_id, stream_name, stream_type, settings).await
    {
        Ok(saved) => saved,
        Err(schema::StreamSettingsError::StreamDeleting(message)) => {
            return Ok(MetaHttpResponse::error_with_header(
                http::StatusCode::BAD_REQUEST,
                message,
            ));
        }
        Err(schema::StreamSettingsError::BadRequest(message)) => {
            return Ok(MetaHttpResponse::bad_request(message));
        }
        Err(schema::StreamSettingsError::NotFound(message)) => {
            return Ok(MetaHttpResponse::not_found(message));
        }
    };
    let settings = saved.settings;

    sync_associated_metadata_stream_retention(org_id, stream_name, stream_type, &settings).await;

    Ok(MetaHttpResponse::ok(""))
}

/// Checks a stream against the caller's permitted object list, using the stream's own type.
fn is_stream_permitted(
    permitted: &HashSet<&str>,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> bool {
    let s_type = match stream_type {
        StreamType::EnrichmentTables => "enrichment_table",
        _ => stream_type.as_str(),
    };
    if permitted.contains(format!("{s_type}:_all_{org_id}").as_str()) {
        return true;
    }
    let grant_name = config::utils::str::into_ofga_supported_format(stream_name);
    permitted.contains(format!("{s_type}:{grant_name}").as_str())
}

async fn sync_associated_metadata_stream_retention(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    settings: &StreamSettings,
) {
    for metadata_stream in associated_metadata_streams(stream_type, stream_name) {
        if !infra::schema::exists(org_id, StreamType::Metadata, &metadata_stream).await {
            continue;
        }

        let metadata_schema =
            match infra::schema::get(org_id, &metadata_stream, StreamType::Metadata).await {
                Ok(schema) => schema,
                Err(e) => {
                    log::warn!(
                        "error getting associated metadata stream {org_id}/{metadata_stream}: {e}"
                    );
                    continue;
                }
            };
        let mut metadata_settings = unwrap_stream_settings(&metadata_schema).unwrap_or_default();
        if metadata_settings.data_retention == settings.data_retention
            && metadata_settings.extended_retention_days == settings.extended_retention_days
        {
            continue;
        }

        metadata_settings.data_retention = settings.data_retention;
        metadata_settings.extended_retention_days = settings.extended_retention_days.clone();
        let mut metadata = metadata_schema.metadata.clone();
        metadata.insert(
            "settings".to_string(),
            json::to_string(&metadata_settings).unwrap(),
        );
        if !metadata.contains_key("created_at") {
            metadata.insert("created_at".to_string(), now_micros().to_string());
        }
        if let Err(e) =
            db::schema::update_setting(org_id, &metadata_stream, StreamType::Metadata, metadata)
                .await
        {
            // The source stream settings have already been saved. A failure to update an
            // associated metadata stream must not fail the original request.
            log::warn!(
                "error updating retention for associated metadata stream {org_id}/{metadata_stream}: {e}"
            );
        }
    }
}

fn associated_metadata_streams(stream_type: StreamType, stream_name: &str) -> Vec<String> {
    if !matches!(
        stream_type,
        StreamType::Logs | StreamType::Metrics | StreamType::Traces
    ) {
        return Vec::new();
    }

    let mut streams = vec![get_distinct_stream_name(stream_type, stream_name)];
    if stream_type == StreamType::Traces {
        streams.push(get_trace_time_index_stream_name(stream_name));
    }
    streams
}

#[tracing::instrument(skip(new_settings))]
pub async fn update_stream_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    mut new_settings: UpdateStreamSettings,
) -> Result<HttpResponse, Error> {
    if is_protected_ai_chat_stream(stream_name) {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            format!("stream '{stream_name}' is reserved and cannot be modified"),
        ));
    }
    if let Some(message) = negative_setting_message([
        ("data_retention", new_settings.data_retention),
        ("max_query_range", new_settings.max_query_range),
        ("flatten_level", new_settings.flatten_level),
    ]) {
        return Ok(MetaHttpResponse::bad_request(message));
    }
    let Some(settings) = infra::schema::get_settings(org_id, stream_name, stream_type).await else {
        return Ok(MetaHttpResponse::not_found("stream not found"));
    };
    // local editable copy; persisted via save_stream_settings below
    let mut settings = (*settings).clone();

    // process new fields first
    let new_fields = std::mem::take(&mut new_settings.fields);
    if !new_fields.add.is_empty() {
        // create new schema and then merge to the existing schema
        let mut fields = Vec::with_capacity(new_fields.add.len());
        for f in new_fields.add {
            let Ok(data_type) = f.r#type.parse::<DataType>() else {
                return Err(Error::other(format!("invalid data type: {}", f.r#type)));
            };
            let name = format_label_name(&f.name);
            fields.push(arrow_schema::Field::new(name, data_type, true));
        }
        let new_schema = Schema::new(fields);
        match infra::schema::merge(org_id, stream_name, stream_type, &new_schema, None).await {
            Ok(Some(_)) => {}
            Ok(None) => {
                return Err(Error::other(
                    "error in update stream settings: update schema is empty".to_string(),
                ));
            }
            Err(e) => {
                return Err(Error::other(format!(
                    "error in update stream settings: {e}"
                )));
            }
        };
    }

    if let Some(v) = new_settings.storage_type {
        settings.storage_type = v;
    }
    if let Some(v) = new_settings.data_retention {
        settings.data_retention = v;
    }
    if let Some(v) = new_settings.flatten_level {
        settings.flatten_level = Some(v);
    }
    if let Some(v) = new_settings.max_query_range {
        settings.max_query_range = v;
    }
    if let Some(v) = new_settings.store_original_data {
        settings.store_original_data = v;
    }
    if let Some(v) = new_settings.approx_partition {
        settings.approx_partition = v;
    }
    if let Err(message) = apply_partition_level_settings(
        stream_type,
        &mut settings,
        new_settings.dynamic_partition,
        new_settings.partition_time_level,
        now_micros(),
    ) {
        return Ok(MetaHttpResponse::bad_request(message));
    }
    // `_all_values` is a derived FTS field, so turning it on is an FTS add
    if let Some(v) = new_settings.index_all_values {
        if v && !settings.index_all_values {
            settings
                .index_fields_updated_at
                .insert(ALL_VALUES_COL_NAME.to_string(), now_micros());
        }
        settings.index_all_values = v;
    }
    if let Some(v) = new_settings.enable_log_patterns_extraction {
        settings.enable_log_patterns_extraction = v;
    }
    if let Some(v) = new_settings.is_llm_stream {
        settings.is_llm_stream = v;
    }
    if let Some(v) = new_settings.security {
        settings.security = v;
    }

    #[cfg(feature = "enterprise")]
    let added_partition_keys: Vec<String> = new_settings
        .partition_keys
        .add
        .iter()
        .filter(|p| !p.disabled)
        .map(|p| p.field.clone())
        .collect();
    // partition_keys: remove-then-add, dedup (by `field`) deferred to normalize.
    if !new_settings.partition_keys.remove.is_empty() {
        settings.partition_keys.retain(|p| {
            !new_settings
                .partition_keys
                .remove
                .iter()
                .any(|r| r.field == p.field)
        });
    }
    if !new_settings.partition_keys.add.is_empty() {
        settings
            .partition_keys
            .extend(new_settings.partition_keys.add);
    }

    // full_text_search_keys: remove first, then add
    if !new_settings.full_text_search_keys.remove.is_empty() {
        settings
            .full_text_search_keys
            .retain(|f| !new_settings.full_text_search_keys.remove.contains(f));
    }
    if !new_settings.full_text_search_keys.add.is_empty() {
        let now = now_micros();
        for field in new_settings.full_text_search_keys.add.iter() {
            if !settings.full_text_search_keys.contains(field) {
                settings.index_fields_updated_at.insert(field.clone(), now);
            }
        }
        settings
            .full_text_search_keys
            .extend(new_settings.full_text_search_keys.add);
    }

    // index_fields: remove first, then add
    if !new_settings.index_fields.remove.is_empty() {
        settings
            .index_fields
            .retain(|f| !new_settings.index_fields.remove.contains(f));
    }
    if !new_settings.index_fields.add.is_empty() {
        let now = now_micros();
        for field in new_settings.index_fields.add.iter() {
            if !settings.index_fields.contains(field) {
                settings.index_fields_updated_at.insert(field.clone(), now);
            }
        }
        settings.index_fields.extend(new_settings.index_fields.add);
    }

    // bloom_filter_fields: remove first, then add
    if !new_settings.bloom_filter_fields.remove.is_empty() {
        settings
            .bloom_filter_fields
            .retain(|f| !new_settings.bloom_filter_fields.remove.contains(f));
    }
    if !new_settings.bloom_filter_fields.add.is_empty() {
        settings
            .bloom_filter_fields
            .extend(new_settings.bloom_filter_fields.add);
    }

    // check for user defined schema
    if !new_settings.defined_schema_fields.remove.is_empty() {
        settings
            .defined_schema_fields
            .retain(|field| !new_settings.defined_schema_fields.remove.contains(field));
    }
    if !new_settings.defined_schema_fields.add.is_empty() {
        settings
            .defined_schema_fields
            .extend(new_settings.defined_schema_fields.add);
    }

    // extended_retention_days: remove first, then add
    if !new_settings.extended_retention_days.remove.is_empty() {
        settings
            .extended_retention_days
            .retain(|range| !new_settings.extended_retention_days.remove.contains(range));
    }
    if !new_settings.extended_retention_days.add.is_empty() {
        settings
            .extended_retention_days
            .extend(new_settings.extended_retention_days.add);
    }

    // distinct_value_fields: remove first, then add

    if !new_settings.distinct_value_fields.remove.is_empty() {
        for f in &new_settings.distinct_value_fields.remove {
            let usage = match check_field_use(org_id, stream_name, stream_type.as_str(), f).await {
                Ok(entry) => entry,
                Err(e) => {
                    return Ok(MetaHttpResponse::error_with_header(
                        http::StatusCode::INTERNAL_SERVER_ERROR,
                        format!("error in updating settings : {e}"),
                    ));
                }
            };
            // if there are multiple uses, we cannot allow it to be removed
            if usage.len() > 1 {
                return Ok(MetaHttpResponse::bad_request(format!(
                    "error in removing distinct field : field {f} if used in dashboards/reports"
                )));
            }
            // here we can be sure that usage is at most 1 record
            if let Some(entry) = usage.first()
                && entry.origin != OriginType::Stream
            {
                return Ok(MetaHttpResponse::bad_request(format!(
                    "error in removing distinct field : field {f} if used in dashboards/reports"
                )));
            }
        }
        // here we are sure that all fields to be removed can be removed,
        // so we bulk filter
        settings.distinct_value_fields.retain(|field| {
            !new_settings
                .distinct_value_fields
                .remove
                .contains(&field.name)
        });
    }
    if !new_settings.distinct_value_fields.add.is_empty() {
        for f in &new_settings.distinct_value_fields.add {
            if f == "count" || f == TIMESTAMP_COL_NAME {
                return Ok(MetaHttpResponse::bad_request(format!(
                    "count and {TIMESTAMP_COL_NAME} are reserved fields and cannot be added"
                )));
            }
            // we ignore full text search fields
            if settings.full_text_search_keys.contains(f) {
                continue;
            }
            let record = DistinctFieldRecord::new(
                OriginType::Stream,
                stream_name,
                org_id,
                stream_name,
                stream_type.to_string(),
                f,
            );
            if let Err(e) = distinct_values::add(record).await {
                return Ok(MetaHttpResponse::error_with_header(
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    format!("error in updating settings : {e}"),
                ));
            }
            // we cannot allow duplicate entries here
            let temp = DistinctField {
                name: f.to_owned(),
                added_ts: now_micros(),
            };
            if !settings.distinct_value_fields.contains(&temp) {
                settings.distinct_value_fields.push(temp);
            }
        }
    }

    if let Some(enable_distinct_fields) = new_settings.enable_distinct_fields {
        // Only reset timestamps when transitioning from disabled to enabled
        let was_enabled = settings.enable_distinct_fields;
        settings.enable_distinct_fields = enable_distinct_fields;
        if !was_enabled && enable_distinct_fields {
            let current_time = now_micros();
            settings.distinct_value_fields.iter_mut().for_each(|f| {
                f.added_ts = current_time;
            });
            log::info!(
                "Re-enabling distinct fields for stream {}/{}/{}. Resetting timestamps for {:?} fields.",
                org_id,
                stream_type,
                stream_name,
                settings.distinct_value_fields
            );
        }
    }

    // Handle cross_links updates
    if !new_settings.cross_links.add.is_empty() || !new_settings.cross_links.remove.is_empty() {
        // Remove links by name
        for link_to_remove in &new_settings.cross_links.remove {
            settings
                .cross_links
                .retain(|l| l.name != link_to_remove.name);
        }

        // Validate and add new links
        for link_to_add in new_settings.cross_links.add {
            if link_to_add.name.is_empty() || link_to_add.url.is_empty() {
                return Ok(MetaHttpResponse::bad_request(
                    "Cross-link name and URL are required",
                ));
            }
            if link_to_add.name.len() > 256 {
                return Ok(MetaHttpResponse::bad_request(
                    "Cross-link name must be 256 characters or less",
                ));
            }
            if !settings
                .cross_links
                .iter()
                .any(|l| l.name == link_to_add.name)
            {
                settings.cross_links.push(link_to_add);
            }
        }

        // Enforce max limit
    }

    #[cfg(feature = "enterprise")]
    if let Some(conflict) = search_pattern_conflict(
        org_id,
        stream_name,
        stream_type,
        &settings,
        &added_partition_keys,
        &new_settings.pattern_associations,
    )
    .await
    {
        return Ok(MetaHttpResponse::bad_request(conflict));
    }

    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = process_association_changes(
            org_id,
            stream_name,
            stream_type,
            new_settings.pattern_associations,
        )
        .await
        {
            return Ok(match e {
                infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::InvalidParams(msg)) => {
                    MetaHttpResponse::bad_request(msg)
                }
                e => MetaHttpResponse::internal_error(format!(
                    "Internal server error while updating pattern associations {e}",
                )),
            });
        }
    }

    save_stream_settings(org_id, stream_name, stream_type, settings).await
}

/// Refuses a change that would leave a search-time pattern unable to protect its field.
#[cfg(feature = "enterprise")]
async fn search_pattern_conflict(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    settings: &StreamSettings,
    added_partition_keys: &[String],
    update: &UpdateSettingsWrapper<PatternAssociation>,
) -> Option<String> {
    let unchanged = added_partition_keys.is_empty() && update.add.is_empty();
    if unchanged || !stream_type.support_sdr() {
        return None;
    }
    let schema = infra::schema::get(org_id, stream_name, stream_type)
        .await
        .unwrap_or_else(|_| Schema::empty());
    let existing = get_pattern_manager()
        .await
        .map(|mgr| mgr.get_associations(org_id, stream_type, stream_name))
        .unwrap_or_default();
    let associations: Vec<_> = existing
        .into_iter()
        .filter(|a| {
            !update
                .remove
                .iter()
                .any(|r| r.field == a.field && r.pattern_id == a.pattern_id)
        })
        .chain(update.add.iter().cloned())
        .collect();
    let partition_keys: Vec<&str> = settings
        .partition_keys
        .iter()
        .filter(|p| !p.disabled)
        .map(|p| p.field.as_str())
        .collect();
    let added: Vec<&str> = added_partition_keys.iter().map(String::as_str).collect();
    search_association_changes_conflict(
        &schema,
        &partition_keys,
        &added,
        &associations,
        &update.add,
    )
}

#[tracing::instrument(skip(cleanup_related_resources, cleanup_enrichment_table_resources))]
pub async fn delete_stream_with_cleanup<F, Fut, E, EFut>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    del_related_feature_resources: bool,
    cleanup_related_resources: F,
    cleanup_enrichment_table_resources: E,
) -> Result<HttpResponse, Error>
where
    F: FnOnce(String, String, StreamType) -> Fut,
    Fut: Future<Output = Result<(), HttpResponse>>,
    E: FnOnce(String, String, StreamType) -> EFut,
    EFut: Future<Output = ()>,
{
    // The audit trail must not be destroyable through the same API it records.
    if org_id == META_ORG_ID && stream_name == AUDIT_STREAM && stream_type == StreamType::Logs {
        return Ok(MetaHttpResponse::bad_request(
            "Cannot delete the audit stream",
        ));
    }
    // Chat history is deleted through the Chat API (which tombstones the
    // session index and lets retention remove the rows), never by dropping
    // the whole org's stream from the streams UI.
    if is_protected_ai_chat_stream(stream_name) {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::BAD_REQUEST,
            format!("stream '{stream_name}' is reserved and cannot be deleted"),
        ));
    }

    let schema = infra::schema::get_versions(org_id, stream_name, stream_type, None)
        .await
        .unwrap();
    if schema.is_empty() {
        // If stream schema doesn't exist, check if this is an enrichment table with a URL job
        if stream_type == StreamType::EnrichmentTables
            && let Ok(Some(_job)) = db::enrichment_table::get_url_job(org_id, stream_name).await
        {
            // URL job exists - delete it and return success
            if let Err(e) = db::enrichment_table::delete_url_job(org_id, stream_name).await {
                return Ok(MetaHttpResponse::internal_error(format!(
                    "failed to delete URL job: {e}"
                )));
            }

            log::info!(
                "Deleted URL job for enrichment table: {}/{}",
                org_id,
                stream_name
            );

            return Ok(MetaHttpResponse::ok(
                "URL job deleted successfully".to_string(),
            ));
        }

        // No schema and no URL job - stream not found
        return Ok(MetaHttpResponse::not_found("stream not found"));
    }

    // Related-resource cleanup includes a graph-locked preflight of every
    // alert owned by this stream. It must run before the schema mutation so a
    // referenced alert rejects the cascade without deleting any member.
    if del_related_feature_resources
        && let Err(response) =
            cleanup_related_resources(org_id.to_string(), stream_name.to_string(), stream_type)
                .await
    {
        return Ok(response);
    }

    // delete stream schema
    if let Err(e) = db::schema::delete(org_id, stream_name, Some(stream_type)).await {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to delete stream schema: {e}"),
        ));
    }

    // create delete for compactor
    if let Err(e) =
        db::compact::retention::delete_stream(org_id, stream_type, stream_name, None).await
    {
        log::error!(
            "Failed to create retention job for stream: {org_id}/{stream_type}/{stream_name}, error: {e}"
        );
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to delete stream: {e}"),
        ));
    }

    delete_associated_metadata_streams(org_id, stream_name, stream_type).await;

    // delete related resource
    if let Err(e) = stream_delete_inner(org_id, stream_type, stream_name).await {
        return Ok(MetaHttpResponse::error_with_header(
            http::StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to delete stream: {e}"),
        ));
    }

    if stream_type == StreamType::EnrichmentTables {
        cleanup_enrichment_table_resources(
            org_id.to_string(),
            stream_name.to_string(),
            stream_type,
        )
        .await;
    }

    // delete ownership
    db::authz::remove_ownership(org_id, stream_type.as_str(), Authz::new(stream_name)).await;

    Ok(MetaHttpResponse::ok("stream deleted"))
}

async fn delete_associated_metadata_streams(
    org_id: &str,
    source_stream: &str,
    stream_type: StreamType,
) {
    for metadata_stream in associated_metadata_streams(stream_type, source_stream) {
        if !infra::schema::exists(org_id, StreamType::Metadata, &metadata_stream).await {
            continue;
        }

        match db::schema::delete(org_id, &metadata_stream, Some(StreamType::Metadata)).await {
            Ok(()) => {
                #[cfg(feature = "enterprise")]
                audit::record_change(audit::Change {
                    reason: Some(format!("deleted with stream {stream_type}/{source_stream}")),
                    ..audit::Change::new(
                        org_id,
                        config::meta::audit::ObjectType::Stream,
                        &format!("{}/{metadata_stream}", StreamType::Metadata),
                        config::meta::audit::ChangeAction::Delete,
                    )
                });
            }
            Err(e) => log::warn!(
                "failed to delete associated metadata stream schema {org_id}/{metadata_stream}: {e}"
            ),
        }
        if let Err(e) = db::compact::retention::delete_stream(
            org_id,
            StreamType::Metadata,
            &metadata_stream,
            None,
        )
        .await
        {
            log::warn!(
                "failed to schedule associated metadata stream deletion {org_id}/{metadata_stream}: {e}"
            );
        }
        if let Err(e) = stream_delete_inner(org_id, StreamType::Metadata, &metadata_stream).await {
            log::warn!(
                "failed to clean associated metadata stream caches {org_id}/{metadata_stream}: {e}"
            );
        }
    }
}

pub async fn stream_delete_inner(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<(), anyhow::Error> {
    #[cfg(feature = "enterprise")]
    {
        use db::re_pattern::remove_stream_associations_after_deletion;
        remove_stream_associations_after_deletion(org_id, stream_name, stream_type).await?;
    }

    // delete stream schema cache
    let key = format!("{org_id}/{stream_type}/{stream_name}");
    log::warn!("Deleting schema cache for key: {key}");
    let mut w = STREAM_SCHEMAS.write().await;
    w.remove(&key);
    drop(w);
    let mut w = STREAM_SCHEMAS_LATEST.write().await;
    infra::schema::remove_latest(&mut w, &key);
    drop(w);

    // delete stream settings cache
    infra::schema::remove_stream_settings(&key).await;

    // delete stream record id generator cache
    {
        STREAM_RECORD_ID_GENERATOR.remove(&key);
    }

    // delete stream compaction offset
    if let Err(e) = db::compact::files::del_offset(org_id, stream_type, stream_name).await {
        log::error!(
            "Failed to delete stream compact offset for stream: {org_id}/{stream_type}/{stream_name}, error: {e}"
        );
        return Err(e);
    }

    Ok(())
}

pub async fn delete_stream_data_by_time_range(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: TimeRange,
) -> Result<String, infra::errors::Error> {
    if org_id == META_ORG_ID && stream_name == AUDIT_STREAM && stream_type == StreamType::Logs {
        return Err(infra::errors::Error::Message(
            "Cannot delete the audit stream".to_string(),
        ));
    }
    if is_protected_ai_chat_stream(stream_name) {
        return Err(infra::errors::Error::Message(format!(
            "stream '{stream_name}' is reserved and cannot be deleted"
        )));
    }

    if time_range.start > time_range.end {
        return Err(infra::errors::Error::Message(
            "Start time must be less than end time".to_string(),
        ));
    }

    // Convert the time range to RFC3339 format
    // we need check the date is hour or day, user can't delete data with minute and second
    let settings = infra::schema::get_settings(org_id, stream_name, stream_type).await;
    let needs_whole_days = delete_needs_whole_days(stream_type, settings.as_deref(), &time_range);
    let start_time = Utc.timestamp_nanos(time_range.start * 1000);
    let end_time = Utc.timestamp_nanos(time_range.end * 1000);
    let (start_time, end_time) = if needs_whole_days {
        if start_time.hour() != 0 || start_time.minute() != 0 || start_time.second() != 0 {
            return Err(infra::errors::Error::Message(
                "Start time must be with zero hour, minute and second".to_string(),
            ));
        }
        if end_time.hour() != 0 || end_time.minute() != 0 || end_time.second() != 0 {
            return Err(infra::errors::Error::Message(
                "End time must be with zero hour, minute and second".to_string(),
            ));
        }
        (
            start_time.format("%Y-%m-%d").to_string(),
            end_time.format("%Y-%m-%d").to_string(),
        )
    } else {
        if start_time.minute() != 0 || start_time.second() != 0 {
            return Err(infra::errors::Error::Message(
                "Start time must be with zero minute and second".to_string(),
            ));
        }
        if end_time.minute() != 0 || end_time.second() != 0 {
            return Err(infra::errors::Error::Message(
                "End time must be with zero minute and second".to_string(),
            ));
        }
        (
            start_time.format("%Y-%m-%dT%H:00:00Z").to_string(),
            end_time.format("%Y-%m-%dT%H:00:00Z").to_string(),
        )
    };

    // Create a job to delete the data by the time range
    let (key, _created) = match db::compact::retention::delete_stream(
        org_id,
        stream_type,
        stream_name,
        Some((start_time.as_str(), end_time.as_str())),
    )
    .await
    {
        Ok(key) => key,
        Err(e) => {
            return Err(infra::errors::Error::Message(e.to_string()));
        }
    };

    // Create a job in the compact manual jobs table
    let job = infra::table::compactor_manual_jobs::CompactorManualJob {
        id: config::ider::ksuid(),
        key,
        status: infra::table::compactor_manual_jobs::Status::Pending,
        created_at: Utc::now().timestamp_micros(),
        ended_at: 0,
    };
    db::compact::compactor_manual_jobs::add_job(job).await
}

/// Readers treat a value below 0 like 0 (the default), so storing one only misleads the reader.
fn negative_setting_message(values: [(&str, Option<i64>); 3]) -> Option<String> {
    values.into_iter().find_map(|(name, value)| {
        value
            .filter(|v| *v < 0)
            .map(|v| format!("{name} must not be negative, got {v}"))
    })
}

/// Applies the dynamic partition switch, then a level set by hand; refused while the switch is on.
fn apply_partition_level_settings(
    stream_type: StreamType,
    settings: &mut StreamSettings,
    dynamic: Option<bool>,
    level: Option<PartitionTimeLevel>,
    now: i64,
) -> Result<(), &'static str> {
    // older clients send unset for a level they leave alone
    let level = level.filter(|level| *level != PartitionTimeLevel::Unset);
    if dynamic.is_none() && level.is_none() {
        return Ok(());
    }
    if !stream_type.support_dynamic_partition() {
        return Err(
            "partition level settings are only supported for logs, metrics and traces streams",
        );
    }
    // a value equal to the env's is no choice of its own: the stream keeps following the env
    if let Some(dynamic) = dynamic {
        let env_default = get_stream_setting_dynamic_partition(stream_type, None);
        settings.partition_time_level.dynamic = (dynamic != env_default).then_some(dynamic);
    }
    let Some(level) = level else {
        return Ok(());
    };
    // a client that sends back the level it read asks for nothing
    if level == settings.partition_time_level.current_level() {
        return Ok(());
    }
    if get_stream_setting_dynamic_partition(stream_type, Some(settings)) {
        return Err("partition_time_level can only be set while dynamic_partition is off");
    }
    settings.partition_time_level.set_level(level, now);
    Ok(())
}

/// Whether a delete of `time_range` on this stream must cover whole days.
/// A failed settings read is an error: the partition level then stays unknown.
pub async fn delete_range_needs_whole_days(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: &TimeRange,
) -> Result<bool, infra::errors::Error> {
    let key = format!("{org_id}/{stream_type}/{stream_name}");
    let settings = match infra::schema::get_stream_settings_atomic(&key) {
        Some(settings) => Some(settings),
        None => {
            let schema = infra::schema::get(org_id, stream_name, stream_type).await?;
            infra::schema::unwrap_stream_settings(&schema).map(std::sync::Arc::new)
        }
    };
    Ok(delete_needs_whole_days(
        stream_type,
        settings.as_deref(),
        time_range,
    ))
}

/// A delete must cover whole days when a day of the range is stored by day.
fn delete_needs_whole_days(
    stream_type: StreamType,
    settings: Option<&StreamSettings>,
    range: &TimeRange,
) -> bool {
    get_partition_time_level(stream_type) == PartitionTimeLevel::Daily
        || (stream_type.support_dynamic_partition()
            && settings.is_some_and(|settings| {
                settings
                    .partition_time_level
                    .touches_daily(range.start, range.end)
            }))
}

async fn transform_stats(
    stats: &mut StreamStats,
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
) {
    stats.storage_size /= SIZE_IN_MB;
    stats.compressed_size /= SIZE_IN_MB;
    stats.index_size /= SIZE_IN_MB;
    stats.mindex_size /= SIZE_IN_MB;
    if stream_type == StreamType::EnrichmentTables
        && let Some(meta) = enrichment_table::get_meta_table_stats(org_id, stream_name).await
    {
        stats.doc_time_min = meta.start_time;
        stats.doc_time_max = meta.end_time;
    }
}

async fn find_reserved_field<'a>(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    mut field_names: impl Iterator<Item = &'a str>,
) -> Option<String> {
    let settings = infra::schema::get_settings(org_id, stream_name, stream_type).await;
    let reserved_columns = match settings.as_deref() {
        Some(settings) => settings.uds_internal_columns(),
        None => StreamSettings::default().uds_internal_columns(),
    };
    field_names
        .find(|name| reserved_columns.iter().any(|r| r == name))
        .map(String::from)
}

pub async fn delete_fields(
    org_id: &str,
    stream_name: &str,
    stream_type: Option<StreamType>,
    fields: &[String],
) -> Result<(), anyhow::Error> {
    if is_protected_ai_chat_stream(stream_name) {
        anyhow::bail!("stream '{stream_name}' is reserved and cannot be modified");
    }
    if fields.is_empty() {
        return Ok(());
    }
    let stream_type = stream_type.unwrap_or_default();
    if let Some(reserved) = find_reserved_field(
        org_id,
        stream_name,
        stream_type,
        fields.iter().map(String::as_str),
    )
    .await
    {
        return Err(anyhow::anyhow!(
            "field [{reserved}] is reserved and cannot be deleted"
        ));
    }
    db::schema::delete_fields(org_id, stream_name, stream_type, fields.to_vec()).await?;
    Ok(())
}

pub fn parse_data_type(s: &str) -> Option<DataType> {
    use DataType::*;
    match s.to_lowercase().as_str() {
        "utf8" => Some(Utf8),
        "largeutf8" | "large_utf8" => Some(LargeUtf8),
        "bool" | "boolean" => Some(Boolean),
        "int64" => Some(Int64),
        "uint64" => Some(UInt64),
        "float64" => Some(Float64),
        _ => None,
    }
}

pub async fn update_fields_type(
    org_id: &str,
    stream_name: &str,
    stream_type: Option<StreamType>,
    field_updates: &[FieldUpdate],
) -> Result<(), anyhow::Error> {
    if is_protected_ai_chat_stream(stream_name) {
        anyhow::bail!("stream '{stream_name}' is reserved and cannot be modified");
    }
    if field_updates.is_empty() {
        return Ok(());
    }
    let stream_type = stream_type.unwrap_or_default();
    if let Some(reserved) = find_reserved_field(
        org_id,
        stream_name,
        stream_type,
        field_updates.iter().map(|f| f.name.as_str()),
    )
    .await
    {
        return Err(anyhow::anyhow!(
            "field [{reserved}] is reserved and cannot be updated"
        ));
    }

    let stream_schema = infra::schema::get_cache(org_id, stream_name, stream_type).await?;
    // Build HashMap of field_name -> (DataType, nullable)
    let mut updates = HashMap::with_capacity(field_updates.len());
    for field_update in field_updates {
        let dt = parse_data_type(&field_update.data_type).ok_or_else(|| {
            anyhow::anyhow!(format!(
                "Unsupported data_type '{}' for field '{}'",
                field_update.data_type, field_update.name
            ))
        })?;
        // handle_diff_schema would leave a non-widening change unapplied and still return Ok
        if let Some(current) = stream_schema
            .field_with_name(&field_update.name)
            .map(|f| f.data_type())
            && current != &dt
            && !infra::schema::is_widening_conversion(current, &dt)
        {
            return Err(anyhow::anyhow!(
                "field [{}] is {current} and cannot be changed to {dt}",
                field_update.name
            ));
        }
        updates.insert(field_update.name.clone(), (dt, field_update.nullable));
    }

    // create a new schema with updated field types
    let new_schema = Schema::new(
        updates
            .into_iter()
            .map(|(name, (data_type, nullable))| {
                Field::new(name, data_type.clone(), nullable.unwrap_or(true))
            })
            .collect::<Vec<_>>(),
    );

    // update schema in db
    let min_ts = now_micros();
    let mut schema_map = std::collections::HashMap::new();
    schema::handle_diff_schema(
        org_id,
        stream_name,
        stream_type,
        false,
        &new_schema,
        min_ts,
        &mut schema_map,
        false,
    )
    .await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use arrow_schema::{DataType, Field};
    use config::meta::stream::{SecuritySourceSetting, UpdateSettingsWrapper};
    use infra::schema::SchemaCache;

    use super::*;

    // unique org so the process-wide schema caches can host these tests in parallel
    const SETTINGS_TEST_ORG: &str = "settings_cache_test_org";

    #[test]
    fn test_is_stream_permitted_uses_each_streams_own_type() {
        let permitted = HashSet::from(["logs:app", "metrics:cpu"]);
        assert!(is_stream_permitted(
            &permitted,
            "o",
            StreamType::Logs,
            "app"
        ));
        assert!(is_stream_permitted(
            &permitted,
            "o",
            StreamType::Metrics,
            "cpu"
        ));
        assert!(!is_stream_permitted(
            &permitted,
            "o",
            StreamType::Logs,
            "cpu"
        ));
        assert!(!is_stream_permitted(
            &permitted,
            "o",
            StreamType::Traces,
            "app"
        ));
    }

    #[test]
    fn test_is_stream_permitted_matches_sanitized_grant_names() {
        let permitted = HashSet::from(["logs:app.v2"]);
        assert!(is_stream_permitted(
            &permitted,
            "o",
            StreamType::Logs,
            "app:v2"
        ));
        assert!(!is_stream_permitted(
            &permitted,
            "o",
            StreamType::Logs,
            "app_v2"
        ));
    }

    #[test]
    fn test_is_stream_permitted_all_grant_and_enrichment_key() {
        let all = HashSet::from(["logs:_all_o"]);
        assert!(is_stream_permitted(&all, "o", StreamType::Logs, "anything"));
        assert!(!is_stream_permitted(
            &all,
            "o",
            StreamType::Metrics,
            "anything"
        ));
        let enrich = HashSet::from(["enrichment_table:geo"]);
        assert!(is_stream_permitted(
            &enrich,
            "o",
            StreamType::EnrichmentTables,
            "geo"
        ));
    }

    #[test]
    fn test_associated_metadata_streams() {
        assert_eq!(
            associated_metadata_streams(StreamType::Logs, "app"),
            vec!["distinct_values_logs_app"]
        );
        assert_eq!(
            associated_metadata_streams(StreamType::Metrics, "cpu"),
            vec!["distinct_values_metrics_cpu"]
        );
        assert_eq!(
            associated_metadata_streams(StreamType::Traces, "default"),
            vec!["distinct_values_traces_default", "trace_time_index_default"]
        );
        assert!(associated_metadata_streams(StreamType::Metadata, "internal").is_empty());
    }

    #[test]
    fn test_stream_res() {
        let stats = StreamStats::default();
        let schema = Schema::new(vec![Field::new("f.c", DataType::Int32, false)]);
        let res = stream_res(
            "default",
            "Test",
            StreamType::Logs,
            schema,
            Some(stats.clone()),
        );
        assert_eq!(res.stats, stats);
    }

    #[test]
    fn test_stream_res_different_types() {
        let schema = Schema::new(vec![
            Field::new("timestamp", DataType::Int64, false),
            Field::new("message", DataType::Utf8, true),
            Field::new("level", DataType::Utf8, true),
        ]);

        // Test Logs stream
        let logs_stream = stream_res("org1", "app-logs", StreamType::Logs, schema.clone(), None);
        assert_eq!(logs_stream.name, "app-logs");
        assert_eq!(logs_stream.stream_type, StreamType::Logs);
        assert_eq!(logs_stream.total_fields, 3);

        // Test Metrics stream
        let metrics_stream = stream_res(
            "org1",
            "cpu_usage",
            StreamType::Metrics,
            schema.clone(),
            None,
        );
        assert_eq!(metrics_stream.stream_type, StreamType::Metrics);
        assert!(metrics_stream.metrics_meta.is_some());

        // Test EnrichmentTables stream
        let enrichment_stream = stream_res(
            "org1",
            "user_data",
            StreamType::EnrichmentTables,
            schema.clone(),
            None,
        );
        assert_eq!(enrichment_stream.stream_type, StreamType::EnrichmentTables);
    }

    #[test]
    fn test_stream_res_with_storage_type() {
        let schema = Schema::new(vec![Field::new("data", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // Storage type should be based on configuration
        assert!(stream.storage_type == LOCAL || stream.storage_type == S3);
    }

    #[test]
    fn test_stream_res_with_metrics_suffixes() {
        let schema = Schema::new(vec![Field::new("value", DataType::Float64, false)]);

        // Test _bucket suffix
        let bucket_stream = stream_res(
            "org1",
            "http_requests_bucket",
            StreamType::Metrics,
            schema.clone(),
            None,
        );
        if let Some(meta) = bucket_stream.metrics_meta {
            assert_eq!(meta.metric_type, config::meta::promql::MetricType::Counter);
        }

        // Test _sum suffix
        let sum_stream = stream_res(
            "org1",
            "http_duration_sum",
            StreamType::Metrics,
            schema.clone(),
            None,
        );
        if let Some(meta) = sum_stream.metrics_meta {
            assert_eq!(meta.metric_type, config::meta::promql::MetricType::Counter);
        }

        // Test _count suffix
        let count_stream = stream_res(
            "org1",
            "http_requests_count",
            StreamType::Metrics,
            schema,
            None,
        );
        if let Some(meta) = count_stream.metrics_meta {
            assert_eq!(meta.metric_type, config::meta::promql::MetricType::Counter);
        }
    }

    #[test]
    fn test_stream_res_with_stats() {
        let stats = StreamStats {
            doc_num: 1000,
            storage_size: 5000000.0,    // 5MB
            compressed_size: 2500000.0, // 2.5MB
            ..Default::default()
        };

        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res(
            "org1",
            "test",
            StreamType::Logs,
            schema,
            Some(stats.clone()),
        );

        assert_eq!(stream.stats.doc_num, 1000);
        assert_eq!(stream.stats.storage_size, 5000000.0);
    }

    #[test]
    fn test_stream_res_schema_mapping() {
        let schema = Schema::new(vec![
            Field::new("string_field", DataType::Utf8, true),
            Field::new("int_field", DataType::Int64, false),
            Field::new("float_field", DataType::Float64, true),
            Field::new("bool_field", DataType::Boolean, false),
        ]);

        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        assert_eq!(stream.schema.len(), 4);

        let string_field = &stream.schema[0];
        assert_eq!(string_field.name, "string_field");
        assert_eq!(string_field.r#type, "Utf8");

        let int_field = &stream.schema[1];
        assert_eq!(int_field.name, "int_field");
        assert_eq!(int_field.r#type, "Int64");
    }

    #[tokio::test]
    async fn test_transform_stats() {
        let mut stats = StreamStats {
            storage_size: 10.0 * 1024.0 * 1024.0,   // 10MB in bytes
            compressed_size: 5.0 * 1024.0 * 1024.0, // 5MB in bytes
            index_size: 2.0 * 1024.0 * 1024.0,      // 2MB in bytes
            mindex_size: 3.0 * 1024.0 * 1024.0,
            ..Default::default()
        };

        transform_stats(&mut stats, "org1", "test", StreamType::Logs).await;

        // Sizes should be converted from bytes to MB
        assert_eq!(stats.storage_size, 10.0);
        assert_eq!(stats.compressed_size, 5.0);
        assert_eq!(stats.index_size, 2.0);
        assert_eq!(stats.mindex_size, 3.0);
    }

    #[tokio::test]
    async fn test_transform_stats_enrichment_table() {
        let mut stats = StreamStats {
            storage_size: 1024.0 * 1024.0, // 1MB
            ..Default::default()
        };

        transform_stats(&mut stats, "org1", "test", StreamType::EnrichmentTables).await;

        assert_eq!(stats.storage_size, 1.0);
    }

    #[tokio::test]
    async fn test_delete_fields_empty() {
        let result = delete_fields("org1", "stream1", Some(StreamType::Logs), &[]).await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn test_delete_fields_rejects_always_reserved_columns() {
        // no persisted settings, so falls back to StreamSettings::default()
        let reserved_fields = [
            TIMESTAMP_COL_NAME.to_string(),
            get_config().common.column_all.clone(),
        ];
        for reserved in reserved_fields {
            let result = delete_fields(
                "org1",
                "stream1",
                Some(StreamType::Logs),
                std::slice::from_ref(&reserved),
            )
            .await;
            assert!(result.is_err(), "expected {reserved} to be rejected");
            let err = result.unwrap_err().to_string();
            assert!(err.contains(&reserved), "reserved={reserved:?} err={err:?}");
        }
    }

    #[tokio::test]
    async fn test_delete_fields_allows_uds_columns_when_feature_disabled() {
        // _original is only reserved when store_original_data is set
        let result = delete_fields(
            "org1",
            "stream1",
            Some(StreamType::Logs),
            &[config::ORIGINAL_DATA_COL_NAME.to_string()],
        )
        .await;
        if let Err(e) = result {
            assert!(
                !e.to_string().contains("is reserved"),
                "expected _original not to be rejected as reserved, got: {e}"
            );
        }
    }

    #[tokio::test]
    async fn test_delete_fields_rejects_reserved_among_others() {
        let result = delete_fields(
            "org1",
            "stream1",
            Some(StreamType::Logs),
            &[
                "a".to_string(),
                TIMESTAMP_COL_NAME.to_string(),
                "b".to_string(),
            ],
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_update_fields_type_rejects_reserved_columns() {
        let result = update_fields_type(
            "org1",
            "stream1",
            Some(StreamType::Logs),
            &[FieldUpdate {
                name: TIMESTAMP_COL_NAME.to_string(),
                data_type: "int64".to_string(),
                nullable: None,
            }],
        )
        .await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_create_stream_rejects_a_stream_key_too_long() {
        infra::db::create_table().await.unwrap();
        let name = "s".repeat(infra::file_list::STREAM_KEY_MAX_LEN);
        let stream = StreamCreate {
            fields: vec![],
            settings: StreamSettings::default(),
        };
        let resp = create_stream("org1", &name, StreamType::Logs, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::BAD_REQUEST);
        assert!(!infra::schema::exists("org1", StreamType::Logs, &name).await);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_stream_delete_records_each_metadata_stream_it_takes_with_it() {
        infra::db::create_table().await.unwrap();
        let name = format!("with_meta_{}", now_micros());
        let distinct = get_distinct_stream_name(StreamType::Logs, &name);
        let fields = Schema::new(vec![Field::new("count", DataType::Int64, true)]);
        db::schema::merge("org1", &distinct, StreamType::Metadata, &fields, None)
            .await
            .unwrap();

        let capture = audit::capture_changes();
        let deleted = (
            format!("metadata/{distinct}"),
            format!("deleted with stream logs/{name}"),
        );
        for want in [vec![deleted], vec![]] {
            delete_associated_metadata_streams("org1", &name, StreamType::Logs).await;
            let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
            let got: Vec<_> = rows
                .into_iter()
                .map(|r| (r.object_type, r.object_id, r.action, r.reason))
                .collect();
            let delete = Some(config::meta::audit::ChangeAction::Delete);
            let want: Vec<_> = want
                .into_iter()
                .map(|(id, reason)| (Some("stream".to_string()), Some(id), delete, Some(reason)))
                .collect();
            assert_eq!(got, want);
        }
    }

    async fn create_update_fields_test_stream(name: &str) {
        infra::db::create_table().await.unwrap();
        let stream = StreamCreate {
            fields: [("status_code", "Utf8"), ("count", "Int64")]
                .into_iter()
                .map(|(name, r#type)| StreamField {
                    name: name.to_string(),
                    r#type: r#type.to_string(),
                })
                .collect(),
            settings: StreamSettings::default(),
        };
        let resp = create_stream("org1", name, StreamType::Logs, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
    }

    async fn persisted_field_type(name: &str, field: &str) -> Option<String> {
        let schema = infra::schema::get_from_db("org1", name, StreamType::Logs)
            .await
            .unwrap();
        schema
            .field_with_name(field)
            .ok()
            .map(|f| f.data_type().to_string())
    }

    fn field_update(name: &str, data_type: &str) -> FieldUpdate {
        FieldUpdate {
            name: name.to_string(),
            data_type: data_type.to_string(),
            nullable: None,
        }
    }

    #[tokio::test]
    async fn test_update_fields_type_refuses_a_change_it_cannot_apply() {
        // the test DB outlives the run, so each run needs fresh stream names
        let name = &format!("refuse_{}", now_micros());
        create_update_fields_test_stream(name).await;
        for requested in ["Int64", "UInt64", "Float64", "Boolean"] {
            let err = update_fields_type(
                "org1",
                name,
                Some(StreamType::Logs),
                &[
                    field_update("count", "Float64"),
                    field_update("status_code", requested),
                ],
            )
            .await
            .unwrap_err();
            assert_eq!(
                err.to_string(),
                format!("field [status_code] is Utf8 and cannot be changed to {requested}")
            );
        }
        // refused as a whole, so the widening change sent with it is not applied either
        assert_eq!(
            persisted_field_type(name, "count").await.as_deref(),
            Some("Int64")
        );
    }

    #[tokio::test]
    async fn test_update_fields_type_accepts_the_changes_the_merge_applies() {
        let name = &format!("accept_{}", now_micros());
        create_update_fields_test_stream(name).await;
        update_fields_type(
            "org1",
            name,
            Some(StreamType::Logs),
            &[
                field_update("count", "Float64"),
                field_update("status_code", "Utf8"),
                field_update("new_field", "Int64"),
            ],
        )
        .await
        .unwrap();
        assert_eq!(
            persisted_field_type(name, "count").await.as_deref(),
            Some("Float64")
        );
        assert_eq!(
            persisted_field_type(name, "new_field").await.as_deref(),
            Some("Int64")
        );
    }

    #[test]
    fn test_stream_res_pattern_associations() {
        let schema = Schema::new(vec![Field::new("message", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // Pattern associations should be empty in non-enterprise mode or when not initialized
        assert!(stream.pattern_associations.is_empty());
    }

    #[test]
    fn test_stream_res_with_settings_metadata() {
        let mut metadata = HashMap::new();
        let settings = StreamSettings {
            full_text_search_keys: vec!["message".to_string()],
            index_fields: vec!["level".to_string()],
            data_retention: 365,
            max_query_range: 3600,
            ..Default::default()
        };
        metadata.insert(
            "settings".to_string(),
            serde_json::to_string(&settings).unwrap(),
        );
        metadata.insert("created_at".to_string(), "1640995200000000".to_string());

        let schema =
            Schema::new_with_metadata(vec![Field::new("message", DataType::Utf8, true)], metadata);

        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        assert_eq!(stream.settings.data_retention, 365);
        assert_eq!(stream.settings.max_query_range, 3600);
        assert!(
            stream
                .settings
                .full_text_search_keys
                .iter()
                .any(|i| i == "message")
        );
    }

    #[test]
    fn test_stream_res_default_settings() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // Should have default settings when no metadata is provided
        let default_settings = StreamSettings::default();
        assert_eq!(
            stream.settings.data_retention,
            default_settings.data_retention
        );
    }

    #[test]
    fn test_stream_res_is_derived_flag() {
        let mut metadata = HashMap::new();
        metadata.insert("is_derived".to_string(), "true".to_string());

        let schema =
            Schema::new_with_metadata(vec![Field::new("field1", DataType::Utf8, true)], metadata);

        let stream = stream_res("org1", "derived_stream", StreamType::Logs, schema, None);
        assert_eq!(stream.is_derived, Some(true));
    }

    #[test]
    fn test_stream_res_marks_system_streams_internal() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "_rumdata", StreamType::Logs, schema.clone(), None);
        assert!(stream.is_internal);
        assert_eq!(json::to_value(&stream).unwrap()["is_internal"], true);

        let errors = stream_res(
            META_ORG_ID,
            "errors",
            StreamType::Logs,
            schema.clone(),
            None,
        );
        assert!(errors.is_internal);
        let user_errors = stream_res("org1", "errors", StreamType::Logs, schema, None);
        assert!(!user_errors.is_internal);
    }

    #[test]
    fn test_stream_res_omits_is_internal_for_user_streams() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "default", StreamType::Logs, schema, None);
        assert!(!stream.is_internal);
        let value = json::to_value(&stream).unwrap();
        assert!(value.get("is_internal").is_none());
    }

    #[test]
    fn test_stream_field_mapping_types() {
        let schema = Schema::new(vec![
            Field::new("binary_field", DataType::Binary, true),
            Field::new("date32_field", DataType::Date32, true),
            Field::new(
                "timestamp_micros",
                DataType::Timestamp(arrow_schema::TimeUnit::Microsecond, None),
                false,
            ),
            Field::new(
                "list_field",
                DataType::List(std::sync::Arc::new(Field::new(
                    "item",
                    DataType::Utf8,
                    true,
                ))),
                true,
            ),
        ]);

        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        assert_eq!(stream.schema.len(), 4);

        // Check that all data types are properly converted to strings
        let binary_field = stream
            .schema
            .iter()
            .find(|f| f.name == "binary_field")
            .unwrap();
        assert_eq!(binary_field.r#type, "Binary");

        let date_field = stream
            .schema
            .iter()
            .find(|f| f.name == "date32_field")
            .unwrap();
        assert_eq!(date_field.r#type, "Date32");
    }

    #[test]
    fn test_metrics_meta_for_non_metrics_stream() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        assert!(stream.metrics_meta.is_none());
    }

    #[test]
    fn test_uds_schema_always_empty() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // UDS schema should always be empty in stream_res
        assert!(stream.uds_schema.is_empty());
    }

    #[test]
    fn test_stream_res_with_created_at_from_stats() {
        let stats = StreamStats {
            created_at: 1640995200000000,
            ..Default::default()
        };

        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, Some(stats));

        // The created_at from schema metadata overrides the stats value
        // Since no metadata is provided, it should be 0 (default)
        assert_eq!(stream.stats.created_at, 0);
    }

    #[test]
    fn test_stream_res_with_created_at_from_metadata() {
        let mut metadata = HashMap::new();
        metadata.insert("created_at".to_string(), "1640995200000000".to_string());

        let schema =
            Schema::new_with_metadata(vec![Field::new("field1", DataType::Utf8, true)], metadata);

        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);
        assert_eq!(stream.stats.created_at, 1640995200000000);
    }

    #[test]
    fn test_stream_res_approx_partition_setting() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // Check that approx_partition is set based on configuration
        assert_eq!(
            stream.settings.approx_partition,
            get_config()
                .common
                .use_stream_settings_for_partitions_enabled
        );
    }

    #[test]
    fn test_stream_res_empty_schema_handling() {
        let empty_schema = Schema::empty();
        let stream = stream_res("org1", "empty", StreamType::Logs, empty_schema, None);

        assert_eq!(stream.total_fields, 0);
        assert!(stream.schema.is_empty());
    }

    #[test]
    fn test_stream_res_with_null_stats() {
        let schema = Schema::new(vec![Field::new("field1", DataType::Utf8, true)]);
        let stream = stream_res("org1", "test", StreamType::Logs, schema, None);

        // Should have default stats when None is passed
        assert_eq!(stream.stats, StreamStats::default());
    }

    /// The `/streams` response is what the family join is built from, and it is served from the
    /// stored schema -- which, for every metric ingested before the writer was fixed, holds a
    /// JSON-quoted family name. The quotes must not reach the client.
    #[test]
    fn test_stream_res_metrics_family_name_served_unquoted_for_a_stored_quoted_schema() {
        let schema = Schema::new(vec![Field::new("value", DataType::Float64, false)])
            .with_metadata(
                [(
                    config::meta::promql::METADATA_LABEL.to_string(),
                    r#"{"metric_type":"Histogram","metric_family_name":"\"http_requests\"","help":"h","unit":"s"}"#
                        .to_string(),
                )],
            );

        let stream = stream_res("org1", "http_requests", StreamType::Metrics, schema, None);
        let meta = stream.metrics_meta.unwrap();

        assert_eq!(meta.metric_family_name, "http_requests");
        assert_eq!(meta.metric_type, promql::MetricType::Histogram);
    }

    #[test]
    fn test_stream_res_metrics_empty_type() {
        let schema = Schema::new(vec![Field::new("value", DataType::Float64, false)]);
        let stream = stream_res("org1", "normal_metric", StreamType::Metrics, schema, None);

        if let Some(meta) = stream.metrics_meta {
            // Should have metric family name same as stream name
            assert_eq!(meta.metric_family_name, "normal_metric");
            assert_eq!(meta.help, "normal_metric");
        }
    }

    #[test]
    fn test_parse_data_type_all_variants() {
        assert_eq!(parse_data_type("utf8"), Some(DataType::Utf8));
        assert_eq!(parse_data_type("UTF8"), Some(DataType::Utf8));
        assert_eq!(parse_data_type("largeutf8"), Some(DataType::LargeUtf8));
        assert_eq!(parse_data_type("large_utf8"), Some(DataType::LargeUtf8));
        assert_eq!(parse_data_type("LARGE_UTF8"), Some(DataType::LargeUtf8));
        assert_eq!(parse_data_type("bool"), Some(DataType::Boolean));
        assert_eq!(parse_data_type("boolean"), Some(DataType::Boolean));
        assert_eq!(parse_data_type("BOOLEAN"), Some(DataType::Boolean));
        assert_eq!(parse_data_type("int64"), Some(DataType::Int64));
        assert_eq!(parse_data_type("INT64"), Some(DataType::Int64));
        assert_eq!(parse_data_type("uint64"), Some(DataType::UInt64));
        assert_eq!(parse_data_type("float64"), Some(DataType::Float64));
        assert_eq!(parse_data_type("FLOAT64"), Some(DataType::Float64));
        // unknown → None
        assert_eq!(parse_data_type("text"), None);
        assert_eq!(parse_data_type(""), None);
        assert_eq!(parse_data_type("int32"), None);
    }

    #[tokio::test]
    async fn test_delete_stream_with_cleanup_refuses_audit_stream() {
        let res = delete_stream_with_cleanup(
            META_ORG_ID,
            AUDIT_STREAM,
            StreamType::Logs,
            false,
            |_, _, _| async { Ok(()) },
            |_, _, _| async {},
        )
        .await
        .expect("the guard returns a response, not an error");
        assert_eq!(res.status(), http::StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_delete_stream_data_by_time_range_refuses_audit_stream() {
        let err = delete_stream_data_by_time_range(
            META_ORG_ID,
            StreamType::Logs,
            AUDIT_STREAM,
            TimeRange { start: 1, end: 0 },
        )
        .await
        .expect_err("the audit stream must not be time-range deletable");
        assert!(err.to_string().contains("Cannot delete the audit stream"));
    }

    #[tokio::test]
    async fn test_delete_stream_data_by_time_range_allows_customer_audit_stream() {
        let err = delete_stream_data_by_time_range(
            "customer_org",
            StreamType::Logs,
            AUDIT_STREAM,
            TimeRange { start: 1, end: 0 },
        )
        .await
        .expect_err("start after end is rejected by the later validation");
        assert!(err.to_string().contains("Start time must be less than end"));
    }

    #[tokio::test]
    async fn test_delete_stream_data_by_time_range_allows_meta_org_non_logs_audit() {
        let err = delete_stream_data_by_time_range(
            META_ORG_ID,
            StreamType::Traces,
            AUDIT_STREAM,
            TimeRange { start: 1, end: 0 },
        )
        .await
        .expect_err("start after end is rejected by the later validation");
        assert!(err.to_string().contains("Start time must be less than end"));
    }

    async fn create_settings_test_stream(name: &str, fields: &[&str]) {
        let _ = infra::db::create_table().await;
        let stream = StreamCreate {
            fields: fields
                .iter()
                .map(|f| StreamField {
                    name: f.to_string(),
                    r#type: "Utf8".to_string(),
                })
                .collect(),
            settings: StreamSettings {
                enable_distinct_fields: false,
                ..Default::default()
            },
        };
        let resp = create_stream(SETTINGS_TEST_ORG, name, StreamType::Logs, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
    }

    async fn evict_settings_test_stream(name: &str) {
        let key = format!("{SETTINGS_TEST_ORG}/{}/{name}", StreamType::Logs);
        STREAM_SCHEMAS_LATEST.write().await.remove(&key);
        infra::schema::remove_stream_settings(&key).await;
    }

    #[test]
    fn test_delete_needs_whole_days() {
        use config::{
            meta::stream::{PartitionTimeLevelChange, StreamPartitionTimeLevel},
            utils::time::{day_micros, hour_micros},
        };
        const DAY: i64 = 1_790_640_000_000_000; // 2026-09-29T00:00:00Z
        let settings = StreamSettings {
            partition_time_level: StreamPartitionTimeLevel {
                dynamic: None,
                changes: vec![PartitionTimeLevelChange {
                    since: DAY,
                    level: PartitionTimeLevel::Daily,
                }],
            },
            ..Default::default()
        };
        let range = |start, end| TimeRange::new(start, end);
        let needs =
            |stream_type, settings, range| delete_needs_whole_days(stream_type, settings, &range);
        let before = DAY - hour_micros(5);
        let hour_of_the_day = range(DAY + hour_micros(1), DAY + hour_micros(2));
        let logs = StreamType::Logs;
        assert!(needs(logs, Some(&settings), hour_of_the_day.clone()));
        assert!(needs(logs, Some(&settings), range(before, DAY + 1)));
        assert!(
            !needs(logs, Some(&settings), range(before, DAY)),
            "ends where the daily day starts"
        );
        assert!(!needs(logs, None, hour_of_the_day.clone()));
        assert!(!needs(
            StreamType::Profiles,
            Some(&settings),
            hour_of_the_day
        ));
        assert!(needs(
            StreamType::Filelist,
            None,
            range(DAY, DAY + day_micros(1))
        ));
    }

    async fn update_settings_test_stream(name: &str, update: UpdateStreamSettings) {
        let resp = update_stream_settings(SETTINGS_TEST_ORG, name, StreamType::Logs, update)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
    }

    async fn settings_test_stream(name: &str) -> StreamSettings {
        get_stream(SETTINGS_TEST_ORG, name, StreamType::Logs)
            .await
            .unwrap()
            .settings
    }

    #[tokio::test]
    async fn test_settings_update_is_read_back_without_waiting_for_the_watcher() {
        // the test DB outlives the run, so each run needs fresh stream names
        let name = &format!("read_back_{}", now_micros());
        create_settings_test_stream(name, &[]).await;
        // cold caches, as after a restart; no schema watcher runs in unit tests
        evict_settings_test_stream(name).await;
        update_settings_test_stream(
            name,
            UpdateStreamSettings {
                enable_distinct_fields: Some(true),
                data_retention: Some(17),
                ..Default::default()
            },
        )
        .await;
        let settings = settings_test_stream(name).await;
        assert!(settings.enable_distinct_fields);
        assert_eq!(settings.data_retention, 17);
    }

    #[tokio::test]
    async fn test_negative_settings_are_refused_and_not_stored() {
        let name = &format!("negative_{}", now_micros());
        create_settings_test_stream(name, &[]).await;
        for update in [
            UpdateStreamSettings {
                data_retention: Some(-5),
                ..Default::default()
            },
            UpdateStreamSettings {
                max_query_range: Some(-3),
                ..Default::default()
            },
            UpdateStreamSettings {
                flatten_level: Some(-1),
                ..Default::default()
            },
        ] {
            let resp = update_stream_settings(SETTINGS_TEST_ORG, name, StreamType::Logs, update)
                .await
                .unwrap();
            assert_eq!(resp.status(), http::StatusCode::BAD_REQUEST);
        }
        let settings = settings_test_stream(name).await;
        assert_eq!(
            (
                settings.data_retention,
                settings.max_query_range,
                settings.flatten_level
            ),
            (0, 0, None)
        );

        let stream = StreamCreate {
            fields: vec![],
            settings: StreamSettings {
                data_retention: -5,
                ..Default::default()
            },
        };
        let other = &format!("negative_create_{}", now_micros());
        let resp = create_stream(SETTINGS_TEST_ORG, other, StreamType::Logs, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::BAD_REQUEST);
    }

    #[test]
    fn test_apply_partition_level_settings() {
        use PartitionTimeLevel::{Daily, Hourly, Unset};
        let apply = |own: Option<bool>, dynamic, level| {
            let mut settings = StreamSettings::default();
            settings.partition_time_level.dynamic = own;
            let now = now_micros();
            apply_partition_level_settings(StreamType::Logs, &mut settings, dynamic, level, now)
                .map(|_| settings.partition_time_level)
        };
        // the switch alone leaves the level where it is
        let on = apply(None, Some(true), None).unwrap();
        assert_eq!(on.dynamic, Some(true));
        assert!(on.changes.is_empty());
        // by hand only while the switch is off, also when turned off in the same request
        assert!(apply(Some(true), None, Some(Daily)).is_err());
        assert!(apply(None, Some(true), Some(Daily)).is_err());
        let off = apply(Some(false), None, Some(Daily)).unwrap();
        assert_eq!(off.changes.len(), 1);
        assert_eq!(off.changes[0].level, Daily);
        assert!(off.changes[0].since > now_micros(), "takes effect later");
        let both = apply(Some(true), Some(false), Some(Daily)).unwrap();
        assert_eq!((both.dynamic, both.changes.len()), (None, 1));
        // the env list is empty in tests: off matches it and clears the stream's own value
        assert_eq!(apply(Some(true), Some(false), None).unwrap().dynamic, None);
        assert_eq!(
            apply(Some(false), Some(true), None).unwrap().dynamic,
            Some(true)
        );
        // older clients resend unset or the level they read: nothing changes, nothing is refused
        for own in [Some(false), Some(true)] {
            for level in [Hourly, Unset] {
                let same = apply(own, None, Some(level)).unwrap();
                assert!(same.changes.is_empty(), "{own:?} {level}");
            }
        }

        let mut settings = StreamSettings::default();
        let refused = apply_partition_level_settings(
            StreamType::Profiles,
            &mut settings,
            Some(true),
            None,
            0,
        );
        assert!(refused.is_err());
        let unset = apply_partition_level_settings(
            StreamType::Profiles,
            &mut settings,
            None,
            Some(Unset),
            0,
        );
        assert!(unset.is_ok());
    }

    #[tokio::test]
    async fn test_dynamic_partition_is_read_back_with_the_level_set_by_hand() {
        let name = &format!("level_by_hand_{}", now_micros());
        create_settings_test_stream(name, &[]).await;
        update_settings_test_stream(
            name,
            UpdateStreamSettings {
                dynamic_partition: Some(false),
                partition_time_level: Some(PartitionTimeLevel::Daily),
                ..Default::default()
            },
        )
        .await;
        let history = settings_test_stream(name).await.partition_time_level;
        assert_eq!(history.dynamic, Some(false));
        assert_eq!(history.changes.len(), 1);
    }

    #[tokio::test]
    async fn test_partition_time_level_write_refuses_other_stream_types() {
        let _ = infra::db::create_table().await;
        let name = &format!("level_refused_{}", now_micros());
        let stream = StreamCreate {
            fields: Vec::new(),
            settings: StreamSettings::default(),
        };
        let resp = create_stream(SETTINGS_TEST_ORG, name, StreamType::Profiles, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        let update = UpdateStreamSettings {
            partition_time_level: Some(PartitionTimeLevel::Daily),
            ..Default::default()
        };
        let resp = update_stream_settings(SETTINGS_TEST_ORG, name, StreamType::Profiles, update)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn test_create_stream_ignores_a_partition_time_level_in_the_body() {
        use config::meta::stream::{PartitionTimeLevelChange, StreamPartitionTimeLevel};
        let _ = infra::db::create_table().await;
        let name = &format!("level_in_create_{}", now_micros());
        let stream = StreamCreate {
            fields: Vec::new(),
            settings: StreamSettings {
                partition_time_level: StreamPartitionTimeLevel {
                    dynamic: Some(true),
                    changes: vec![PartitionTimeLevelChange {
                        since: 1,
                        level: PartitionTimeLevel::Daily,
                    }],
                },
                ..Default::default()
            },
        };
        let resp = create_stream(SETTINGS_TEST_ORG, name, StreamType::Logs, stream)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        let history = settings_test_stream(name).await.partition_time_level;
        assert!(history.changes.is_empty());
        // the env list is empty in tests, so this is the stream without a value of its own
        assert_eq!(history.dynamic, Some(false));
    }

    #[tokio::test]
    async fn test_settings_update_right_after_create_finds_the_stream() {
        let name = &format!("right_after_create_{}", now_micros());
        create_settings_test_stream(name, &[]).await;
        update_settings_test_stream(
            name,
            UpdateStreamSettings {
                data_retention: Some(17),
                ..Default::default()
            },
        )
        .await;
        assert_eq!(settings_test_stream(name).await.data_retention, 17);
    }

    #[tokio::test]
    async fn test_back_to_back_settings_updates_keep_both_changes() {
        let name = &format!("back_to_back_{}", now_micros());
        create_settings_test_stream(name, &["fa", "fb"]).await;
        evict_settings_test_stream(name).await;
        for field in ["fa", "fb"] {
            update_settings_test_stream(
                name,
                UpdateStreamSettings {
                    index_fields: UpdateSettingsWrapper {
                        add: vec![field.to_string()],
                        remove: vec![],
                    },
                    ..Default::default()
                },
            )
            .await;
        }
        // read what was persisted, not what this node cached
        evict_settings_test_stream(name).await;
        let index_fields = settings_test_stream(name).await.index_fields;
        assert!(
            index_fields.iter().any(|i: &String| i == "fa"),
            "{index_fields:?}"
        );
        assert!(
            index_fields.iter().any(|i: &String| i == "fb"),
            "{index_fields:?}"
        );
    }

    #[tokio::test]
    async fn test_settings_update_replaces_security_only_when_sent() {
        let name = &format!("security_{}", now_micros());
        create_settings_test_stream(name, &[]).await;
        let security = |pack_version| SecuritySourceSetting {
            source_type: "entity".to_string(),
            pack_id: "entity".to_string(),
            pack_version,
            ..Default::default()
        };
        for pack_version in [1, 2] {
            update_settings_test_stream(
                name,
                UpdateStreamSettings {
                    security: Some(Some(security(pack_version))),
                    ..Default::default()
                },
            )
            .await;
        }
        update_settings_test_stream(
            name,
            UpdateStreamSettings {
                data_retention: Some(17),
                ..Default::default()
            },
        )
        .await;
        // read what was persisted, not what this node cached
        evict_settings_test_stream(name).await;
        assert_eq!(settings_test_stream(name).await.security, Some(security(2)));

        update_settings_test_stream(
            name,
            UpdateStreamSettings {
                security: Some(None),
                ..Default::default()
            },
        )
        .await;
        evict_settings_test_stream(name).await;
        assert_eq!(settings_test_stream(name).await.security, None);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_pattern_blocks_a_partition_key_change_only_where_it_has_an_effect() {
        use config::meta::stream::ALL_STREAM_TYPES;
        use o2_enterprise::enterprise::re_patterns::PatternManager;

        const ORG: &str = "sdr_partition_key_org";
        if PATTERN_MANAGER.get().is_none() {
            let _ = PATTERN_MANAGER.set(PatternManager::empty());
        }
        let manager = PATTERN_MANAGER.get().unwrap();
        manager.insert_pattern(infra::table::re_pattern::PatternEntry {
            id: "partition_secret".to_string(),
            org: ORG.to_string(),
            name: "partition_secret".to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: r"SECRETVAL\d+".to_string(),
        });
        let association = PatternAssociation {
            field: "host".to_string(),
            pattern_id: "partition_secret".to_string(),
            policy: "Redact".to_string(),
            apply_at: "AtSearch".to_string(),
            ..Default::default()
        };
        for stream_type in ALL_STREAM_TYPES {
            manager
                .update_associations(ORG, stream_type, "s", vec![], vec![association.clone()])
                .unwrap();
            let conflict = search_pattern_conflict(
                ORG,
                "s",
                stream_type,
                &StreamSettings::default(),
                &["host".to_string()],
                &UpdateSettingsWrapper::default(),
            )
            .await;
            assert_eq!(
                conflict.is_some(),
                stream_type.support_sdr(),
                "{stream_type}: {conflict:?}"
            );
        }
    }

    #[test]
    fn test_drop_metadata_only_streams_drops_empty_metrics_bases_with_a_suffixed_stream() {
        let listed = |stream_type: StreamType, name: &str, has_fields: bool| StreamSchema {
            stream_name: name.to_string(),
            stream_type,
            schema: Schema::empty(),
            has_fields,
        };
        let metrics = StreamType::Metrics;
        let kept = vec![
            listed(metrics, "latency_bucket", true),
            listed(metrics, "latency_count", true),
            listed(metrics, "no_buckets_count", true),
            listed(metrics, "summary_with_quantiles", true),
            listed(metrics, "summary_with_quantiles_sum", true),
            listed(metrics, "metadata_before_samples", false),
            listed(metrics, "suffix_is_a_log_stream", false),
            listed(StreamType::Logs, "suffix_is_a_log_stream_count", true),
            listed(StreamType::Logs, "latency", false),
            listed(StreamType::Logs, "empty_log", false),
            listed(StreamType::Logs, "empty_log_count", true),
        ];
        let mut streams = kept.clone();
        streams.push(listed(metrics, "latency", false));
        streams.push(listed(metrics, "no_buckets", false));
        drop_metadata_only_streams(&mut streams);
        let names = |streams: &[StreamSchema]| -> Vec<(StreamType, String)> {
            let name = |s: &StreamSchema| (s.stream_type, s.stream_name.clone());
            streams.iter().map(name).collect()
        };
        assert_eq!(names(&streams), names(&kept));
    }

    #[tokio::test]
    async fn test_metadata_only_streams_stay_hidden_from_a_grant_on_the_plain_name() {
        let org = "metadata_only_hidden_org";
        let row = Schema::new(vec![Field::new("value", DataType::Float64, true)]);
        for (key, schema) in [
            ("metrics/latency", Schema::empty()),
            ("metrics/latency_bucket", row),
        ] {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(format!("{org}/{key}"), SchemaCache::new(schema));
        }
        let base_grant = Some(vec!["metrics:latency".to_string()]);
        for fetch_schema in [false, true] {
            for (permitted, expected) in
                [(None, vec!["latency_bucket"]), (base_grant.clone(), vec![])]
            {
                let streams = try_get_streams(org, None, fetch_schema, permitted)
                    .await
                    .unwrap();
                let names: Vec<&str> = streams.iter().map(|s| s.name.as_str()).collect();
                assert_eq!(names, expected);
            }
        }
    }

    #[test]
    fn test_stream_res_separates_family_metadata_from_the_streams_own() {
        let described = |name: &str, family: &str| {
            let blob = format!(
                r#"{{"metric_type":"Histogram","metric_family_name":"{family}","help":"h","unit":"ms"}}"#
            );
            let metadata =
                std::collections::HashMap::from([(promql::METADATA_LABEL.to_string(), blob)]);
            let schema = Schema::empty().with_metadata(metadata);
            stream_res("org1", name, StreamType::Metrics, schema, None)
        };
        for suffix in promql::CLASSIC_HISTOGRAM_SUFFIXES {
            let name = format!("latency{suffix}");
            let stream = described(&name, "latency");
            let own = stream.metrics_meta.unwrap();
            assert_eq!(own.metric_type, promql::MetricType::Counter);
            assert_eq!((own.help, own.unit), (name, String::new()));
            let family = stream.family_meta.unwrap();
            assert_eq!(family.metric_type, promql::MetricType::Histogram);
            assert_eq!(family.metric_family_name, "latency");
            assert_eq!(family.unit, "ms");
        }
        for (name, family) in [
            ("latency", "latency"),
            ("latency_count", "latency_count"),
            ("httplatency", "httpLatency"),
        ] {
            let stream = described(name, family);
            assert!(stream.family_meta.is_none());
            assert_eq!(stream.metrics_meta.unwrap().unit, "ms");
        }
    }
}
