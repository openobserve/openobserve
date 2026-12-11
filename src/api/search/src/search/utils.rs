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

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use config::{
    ALL_VALUES_COL_NAME, ID_COL_NAME, INDEX_FIELD_NAME_FOR_ALL, ORIGINAL_DATA_COL_NAME,
    TIMESTAMP_COL_NAME,
    meta::{sql::TableReferenceExt, stream::StreamType},
};
use hashbrown::HashMap;
use infra::errors::{Error, ErrorCodes};
pub use openobserve_core::authz::StreamPermissionResourceType;
#[cfg(feature = "enterprise")]
pub use openobserve_core::authz::{check_cipher_key_permissions, check_stream_permissions};
use search::sql::Sql;

// ============================================================================
// Query Validation Helpers
// ============================================================================

/// Extracts a boolean query parameter
/// Accepts "true" (case-insensitive) as true, anything else as false
/// Returns false if parameter is not present
pub fn get_bool_from_request(query: &HashMap<String, String>, param_name: &str) -> bool {
    query
        .get(param_name)
        .and_then(|v| v.to_lowercase().parse::<bool>().ok())
        .unwrap_or(false)
}

/// The comma-separated values of a query parameter, without empty entries.
pub fn get_list_from_request(query: &HashMap<String, String>, param_name: &str) -> Vec<String> {
    query.get(param_name).map_or(vec![], |v| {
        v.split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect()
    })
}

/// Validates query fields against stream schema and User-Defined Schema (UDS)
/// Returns Ok(()) if validation passes, or error if fields are invalid
/// Replace the engine-reported valid-fields list in a `SearchFieldNotFound`
/// error with the streams' real schema fields. The engine only sees the
/// pruned scan schema, so its list is misleading; the real list lets the HTTP
/// layer build useful did-you-mean suggestions.
pub async fn enrich_field_error(
    err: Error,
    org_id: &str,
    stream_type: StreamType,
    stream_names: &[String],
) -> Error {
    let Error::ErrorCode(ErrorCodes::SearchFieldNotFound(inner)) = &err else {
        return err;
    };
    let mut fields: Vec<String> = Vec::new();
    for stream in stream_names {
        if let Ok(schema) = infra::schema::get(org_id, stream, stream_type).await {
            fields.extend(schema.fields().iter().map(|f| f.name().to_owned()));
        }
    }
    fields.sort();
    fields.dedup();
    match crate::service::error_suggest::rebuild_field_not_found(inner, &fields) {
        Some(new_inner) => Error::ErrorCode(ErrorCodes::SearchFieldNotFound(new_inner)),
        None => err,
    }
}

/// Refuses a field `sql` reads that is not in the schema, or the UDS, of one of `stream_names`.
pub async fn validate_query_fields<S: AsRef<str>>(
    org_id: &str,
    stream_names: &[S],
    stream_type: StreamType,
    sql: &str,
) -> Result<(), Error> {
    let search_query = proto::cluster_rpc::SearchQuery {
        sql: sql.to_string(),
        ..Default::default()
    };
    let sql = Sql::new(&search_query, org_id, stream_type, None).await?;

    for stream_name in stream_names {
        validate_stream_fields(org_id, stream_name.as_ref(), stream_type, &sql).await?;
    }

    Ok(())
}

/// Checks the fields `sql` reads from `stream_name` against that stream's schema and UDS.
async fn validate_stream_fields(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    sql: &Sql,
) -> Result<(), Error> {
    // A bare stream name can refer to multiple types within the same query.
    let mut targets: Vec<_> = sql
        .stream_names
        .iter()
        .filter(|r| r.stream_name() == stream_name)
        .map(|r| {
            (
                r.get_stream_type(stream_type),
                sql.columns.get(r).cloned().unwrap_or_default(),
            )
        })
        .collect();
    if targets.is_empty() {
        targets.push((
            stream_type,
            sql.columns.values().flatten().cloned().collect(),
        ));
    }

    for (target_stream_type, target_fields) in targets {
        let schema = infra::schema::get(org_id, stream_name, target_stream_type)
            .await
            .map_err(|_| {
                Error::ErrorCode(ErrorCodes::SearchStreamNotFound(stream_name.to_string()))
            })?;
        let settings = infra::schema::get_settings(org_id, stream_name, target_stream_type).await;
        let uds_fields = schema::effective_uds_fields(
            target_stream_type,
            &infra::schema::get_stream_setting_defined_schema_fields(&settings),
        );

        for field in target_fields {
            if is_system_field(&field) {
                continue;
            }

            if schema.field_with_name(&field).is_err() {
                let valid = schema
                    .fields()
                    .iter()
                    .map(|f| f.name().to_owned())
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(Error::ErrorCode(ErrorCodes::SearchFieldNotFound(format!(
                    "No field named {field}. Valid fields are {valid}.",
                ))));
            }

            if !uds_fields.is_empty() && !uds_fields.contains(&field) {
                let mut valid = schema
                    .fields()
                    .iter()
                    .map(|f| f.name().as_str())
                    .filter(|name| uds_fields.contains(*name))
                    .collect::<Vec<_>>();
                valid.sort_unstable();
                let valid = valid.join(", ");
                return Err(Error::ErrorCode(ErrorCodes::SearchFieldNotFound(format!(
                    "No field named {field}. Field exists in the stream but not in its User-Defined Schema (UDS). Valid fields are {valid}.",
                ))));
            }
        }
    }

    Ok(())
}

/// Checks if a field is a system field that should always be allowed
fn is_system_field(field: &str) -> bool {
    field == TIMESTAMP_COL_NAME
        || field == INDEX_FIELD_NAME_FOR_ALL
        || field == ID_COL_NAME
        || field == ORIGINAL_DATA_COL_NAME
        || field == ALL_VALUES_COL_NAME
}

/// Guard that cancels an in-flight streaming search when the HTTP response is
/// dropped before the search finishes — i.e. the client disconnected (closed
/// the browser tab, navigated away, network dropped).
///
/// The guard is moved into the response stream's closure so it shares the
/// stream's lifetime. Call [`SearchStreamGuard::mark_finished`] once a terminal
/// event (`Done` / `Error` / `Cancelled`) has been produced; otherwise its
/// `Drop` assumes the stream was torn down early and cancels the query.
///
/// Cancellation is keyed by the parent `trace_id`; the query manager removes
/// every internal sub-query sharing that prefix, so multi-stream searches are
/// covered too. Cancellation requires the enterprise build — on the open-source
/// build the guard only logs the disconnect.
pub struct SearchStreamGuard {
    org_id: String,
    trace_id: String,
    finished: bool,
    /// Set when the stream drops before a terminal event, so the request is reported as a 499.
    client_left: Arc<AtomicBool>,
}

impl SearchStreamGuard {
    pub fn new(org_id: String, trace_id: String) -> Self {
        Self {
            org_id,
            trace_id,
            finished: false,
            client_left: Arc::default(),
        }
    }

    pub fn trace_id(&self) -> &str {
        &self.trace_id
    }

    /// The flag `Drop` sets once the client has left.
    pub fn client_left(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.client_left)
    }

    /// Mark the search as completed so `Drop` does not cancel it.
    pub fn mark_finished(&mut self) {
        self.finished = true;
    }
}

impl Drop for SearchStreamGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        self.client_left.store(true, Ordering::Release);
        // The response stream was dropped before a terminal event was produced:
        // the client is gone. Cancel the still-running query so we stop burning
        // resources on results nobody will read.
        #[cfg(feature = "enterprise")]
        {
            let org_id = std::mem::take(&mut self.org_id);
            let trace_id = std::mem::take(&mut self.trace_id);
            log::info!(
                "[trace_id {trace_id}] client disconnected before search finished, cancelling query"
            );
            tokio::spawn(async move {
                match super::query_manager::cancel_in_cluster(&org_id, &trace_id).await {
                    Ok(res) => log::info!("[trace_id {trace_id}] query canceled: {res:?}"),
                    Err(e) => log::error!("[trace_id {trace_id}] failed to cancel query: {e}"),
                }
            });
        }
        #[cfg(not(feature = "enterprise"))]
        log::debug!(
            "[trace_id {}] client disconnected before search finished (org {}); \
             query cancellation requires the enterprise build",
            self.trace_id,
            self.org_id
        );
    }
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use hashbrown::HashMap;

    use super::*;

    // An unfinished guard spawns its cancel on drop in enterprise builds, so it needs a runtime.
    #[tokio::test]
    async fn test_search_stream_guard_mark_finished() {
        let mut guard = SearchStreamGuard::new("org".to_string(), "trace".to_string());
        assert!(!guard.finished);
        guard.mark_finished();
        assert!(guard.finished);
        // A finished guard must not attempt cancellation when dropped.
        let left = guard.client_left();
        drop(guard);
        assert!(!left.load(std::sync::atomic::Ordering::Relaxed));

        let left = SearchStreamGuard::new("org".to_string(), "trace".to_string()).client_left();
        assert!(left.load(std::sync::atomic::Ordering::Relaxed));
    }

    #[test]
    fn test_get_bool_from_request() {
        let mut params = HashMap::new();

        // Test "true"
        params.insert("validate".to_string(), "true".to_string());
        assert!(get_bool_from_request(&params, "validate"));

        // Test "True" (case insensitive)
        params.insert("validate".to_string(), "True".to_string());
        assert!(get_bool_from_request(&params, "validate"));

        // Test "false"
        params.insert("validate".to_string(), "false".to_string());
        assert!(!get_bool_from_request(&params, "validate"));

        // Test "False" (case insensitive)
        params.insert("validate".to_string(), "False".to_string());
        assert!(!get_bool_from_request(&params, "validate"));

        // Test invalid value (treated as false)
        params.insert("validate".to_string(), "1".to_string());
        assert!(!get_bool_from_request(&params, "validate"));

        // Test missing parameter
        params.clear();
        assert!(!get_bool_from_request(&params, "validate"));
    }

    #[test]
    fn test_is_system_field() {
        // Test all system fields using constants
        assert!(is_system_field(config::TIMESTAMP_COL_NAME)); // "_timestamp"
        assert!(is_system_field(config::INDEX_FIELD_NAME_FOR_ALL)); // "_all"
        assert!(is_system_field(config::ID_COL_NAME)); // "_o2_id"
        assert!(is_system_field(config::ORIGINAL_DATA_COL_NAME)); // "_original"
        assert!(is_system_field(config::ALL_VALUES_COL_NAME)); // "_all_values"

        // Test non-system fields
        assert!(!is_system_field("custom_field"));
        assert!(!is_system_field("user_id"));
        assert!(!is_system_field("message")); // MESSAGE_COL_NAME is not a system field
        assert!(!is_system_field(""));
    }

    #[tokio::test]
    async fn test_validate_query_fields_join_with_mixed_uds() {
        use config::meta::stream::{StreamSettings, StreamType};
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_join_uds";
        let stream_name_a = "oly";
        let stream_name_b = "test1";
        let stream_type = StreamType::Logs;

        // Create schema for table "oly" with field "continent"
        let schema_a = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("continent", DataType::Utf8, true),
        ]);

        // Create schema for table "test1" with field "continent"
        let schema_b = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("continent", DataType::Utf8, true),
        ]);

        // Create cache keys
        let cache_key_a = format!("{}/{}/{}", org_id, stream_type, stream_name_a);
        let cache_key_b = format!("{}/{}/{}", org_id, stream_type, stream_name_b);

        // Store schemas in cache
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(cache_key_a.clone(), SchemaCache::new(schema_a));
            w.insert(cache_key_b.clone(), SchemaCache::new(schema_b));
        }

        // Create UDS settings:
        // - "oly" has UDS with "continent" field (allowed)
        // - "test1" has UDS with "other_field" but NOT "continent" (should fail)
        let settings_a = StreamSettings {
            defined_schema_fields: vec!["continent".to_string()],
            ..Default::default()
        };

        let settings_b = StreamSettings {
            defined_schema_fields: vec!["other_field".to_string()], // UDS without continent
            ..Default::default()
        };

        infra::schema::put_stream_settings_batch(vec![
            (cache_key_a.clone(), std::sync::Arc::new(settings_a)),
            (cache_key_b.clone(), std::sync::Arc::new(settings_b)),
        ])
        .await;

        // Test the JOIN query where:
        // - a.continent is valid (exists in schema AND in UDS for "oly")
        // - b.continent should FAIL (exists in schema but NOT in UDS for "test1")
        let sql = r#"SELECT a.continent AS "namespace_a", b.continent AS "namespace_b"
FROM "oly" AS a
JOIN "test1" AS b"#;

        // Validate both streams:
        // - stream_name_a (oly) should pass (continent is in UDS)
        // - stream_name_b (test1) should fail (continent is NOT in UDS)
        let result_a = validate_query_fields(org_id, &[stream_name_a], stream_type, sql).await;
        assert!(result_a.is_ok(), "Expected oly validation to pass");

        let result = validate_query_fields(org_id, &[stream_name_b], stream_type, sql).await;

        // Cleanup
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.remove(&cache_key_a);
            w.remove(&cache_key_b);
        }
        infra::schema::remove_stream_settings(&cache_key_a).await;
        infra::schema::remove_stream_settings(&cache_key_b).await;

        // Assert that validation fails with the correct error
        assert!(
            result.is_err(),
            "Expected validation to fail for JOIN with mixed UDS"
        );

        let err = result.unwrap_err();
        let err_msg = format!("{:?}", err);
        assert!(
            err_msg.contains("continent") && err_msg.contains("User-Defined Schema"),
            "Expected error about field not in UDS, got: {}",
            err_msg
        );
    }

    #[tokio::test]
    async fn test_validate_query_fields_uds_hint_lists_real_fields_sorted() {
        use config::meta::stream::{StreamSettings, StreamType};
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let cache_key = format!("test_org_uds_hint/{}/app", StreamType::Logs);
        let schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("zeta", DataType::Utf8, true),
            Field::new("hidden", DataType::Utf8, true),
            Field::new("alpha", DataType::Utf8, true),
        ]);
        STREAM_SCHEMAS_LATEST
            .write()
            .await
            .insert(cache_key.clone(), SchemaCache::new(schema));
        let settings = StreamSettings {
            defined_schema_fields: vec!["zeta".into(), "ghost".into(), "alpha".into()],
            ..Default::default()
        };
        infra::schema::put_stream_settings_batch(vec![(
            cache_key.clone(),
            std::sync::Arc::new(settings),
        )])
        .await;

        let result = validate_query_fields(
            "test_org_uds_hint",
            &["app"],
            StreamType::Logs,
            r#"SELECT hidden FROM "app""#,
        )
        .await;
        STREAM_SCHEMAS_LATEST.write().await.remove(&cache_key);

        let msg = result.unwrap_err().to_string();
        assert!(msg.contains("Valid fields are alpha, zeta."), "{msg}");
    }

    #[tokio::test]
    async fn test_validate_query_fields_join_enrichment_table() {
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = "test_org_join_enrich";
        let logs_key = format!("{org_id}/{}/app", StreamType::Logs);
        let enrich_key = format!("{org_id}/{}/geo", StreamType::EnrichmentTables);
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(
                logs_key.clone(),
                SchemaCache::new(Schema::new(vec![
                    Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
                    Field::new("ip", DataType::Utf8, true),
                ])),
            );
            w.insert(
                enrich_key.clone(),
                SchemaCache::new(Schema::new(vec![
                    Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
                    Field::new("addr", DataType::Utf8, true),
                    Field::new("country", DataType::Utf8, true),
                ])),
            );
        }

        let sql = r#"SELECT a.ip, b.country FROM "app" AS a JOIN "enrichment_tables"."geo" AS b ON a.ip = b.addr"#;
        let logs_res = validate_query_fields(org_id, &["app"], StreamType::Logs, sql).await;
        let enrich_res = validate_query_fields(org_id, &["geo"], StreamType::Logs, sql).await;

        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.remove(&logs_key);
            w.remove(&enrich_key);
        }

        assert!(logs_res.is_ok(), "logs side failed: {logs_res:?}");
        assert!(enrich_res.is_ok(), "enrichment side failed: {enrich_res:?}");
    }

    #[tokio::test]
    async fn test_validate_query_fields_same_name_logs_uds() {
        check_same_name_join_uds(
            StreamType::Logs,
            r#"SELECT l.secret FROM "logs"."app" l JOIN "enrichment_tables"."app" e ON l.id = e.id"#,
        )
        .await;
    }

    #[tokio::test]
    async fn test_validate_query_fields_same_name_enrichment_uds() {
        check_same_name_join_uds(
            StreamType::EnrichmentTables,
            r#"SELECT e.secret FROM "app" l JOIN "enrichment_tables"."app" e ON l.id = e.id"#,
        )
        .await;
    }

    async fn check_same_name_join_uds(restricted_type: StreamType, sql: &str) {
        use config::meta::stream::StreamSettings;
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let org_id = format!("test_org_same_name_{restricted_type}_uds");
        let logs_key = format!("{org_id}/{}/app", StreamType::Logs);
        let enrich_key = format!("{org_id}/{}/app", StreamType::EnrichmentTables);
        let schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("id", DataType::Utf8, true),
            Field::new("secret", DataType::Utf8, true),
        ]);
        {
            let mut cache = STREAM_SCHEMAS_LATEST.write().await;
            for (stream_type, key) in [
                (StreamType::Logs, &logs_key),
                (StreamType::EnrichmentTables, &enrich_key),
            ] {
                let settings = StreamSettings {
                    defined_schema_fields: if stream_type == restricted_type {
                        vec!["id".to_string()]
                    } else {
                        Vec::new()
                    },
                    ..Default::default()
                };
                let metadata = std::collections::HashMap::from([(
                    "settings".to_string(),
                    serde_json::to_string(&settings).unwrap(),
                )]);
                cache.insert(
                    key.clone(),
                    SchemaCache::new(schema.clone().with_metadata(metadata)),
                );
            }
        }

        let invalid = validate_query_fields(&org_id, &["app"], StreamType::Logs, sql).await;
        let valid = validate_query_fields(
            &org_id,
            &["app"],
            StreamType::Logs,
            &sql.replace("secret", "id"),
        )
        .await;

        {
            let mut cache = STREAM_SCHEMAS_LATEST.write().await;
            cache.remove(&logs_key);
            cache.remove(&enrich_key);
        }
        infra::schema::remove_stream_settings(&logs_key).await;
        infra::schema::remove_stream_settings(&enrich_key).await;

        assert!(
            matches!(
                &invalid,
                Err(Error::ErrorCode(ErrorCodes::SearchFieldNotFound(message)))
                    if message.contains("secret") && message.contains("User-Defined Schema")
            ),
            "{invalid:?}"
        );
        assert!(valid.is_ok(), "{valid:?}");
    }
}

// ============================================================================
// Query Field Validation Tests with UDS - Edge Cases Testing
// ============================================================================

#[cfg(test)]
mod validate_query_edge_cases {
    //! Edge case tests for query field validation across different UDS configurations.
    //!
    //! **Validation Strategy:** Based on DataFusion CLI testing,
    //! OpenObserve implements STRICT validation that aligns with DataFusion's behavior:
    //! - All fields must exist in the stream's schema
    //! - All fields must be in the stream's UDS (if UDS is defined)
    //! - Validation is per-table in JOIN queries
    //! - Applies to all query types: SELECT, JOIN, subquery, CTE, UNION

    use super::*;

    mod helpers {
        use arrow_schema::{DataType, Field, Schema};
        use config::meta::stream::{StreamSettings, StreamType};
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        use super::*;

        /// Test context holding stream configurations
        pub(super) struct TestContext {
            pub(super) org_id: String,
            pub(super) stream_type: StreamType,
            pub(super) cache_key_oly: String,
            pub(super) cache_key_test1: String,
        }

        impl TestContext {
            pub(super) async fn cleanup(&self) {
                {
                    let mut w = STREAM_SCHEMAS_LATEST.write().await;
                    w.remove(&self.cache_key_oly);
                    w.remove(&self.cache_key_test1);
                }
                infra::schema::remove_stream_settings(&self.cache_key_oly).await;
                infra::schema::remove_stream_settings(&self.cache_key_test1).await;
            }
        }

        /// Helper to create realistic schema for Olympic data streams
        pub(super) fn create_olympic_schema() -> Schema {
            Schema::new(vec![
                Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
                Field::new("body", DataType::Utf8, true),
                Field::new("bronze_medals", DataType::Int64, true),
                Field::new("continent", DataType::Utf8, true),
                Field::new("flag_url", DataType::Utf8, true),
                Field::new("gold_medals", DataType::Int64, true),
                Field::new("id", DataType::Utf8, true),
                Field::new("name", DataType::Utf8, true),
                Field::new("rank", DataType::Int64, true),
                Field::new("total_medals", DataType::Int64, true),
                Field::new("unique_id", DataType::Utf8, true),
            ])
        }

        /// UDS Configuration: No UDS defined (all fields allowed)
        pub(super) fn uds_empty() -> StreamSettings {
            StreamSettings::default()
        }

        /// UDS Configuration: UDS WITHOUT continent field
        /// Fields: body, id, name, total_medals, unique_id
        pub(super) fn uds_without_continent() -> StreamSettings {
            StreamSettings {
                defined_schema_fields: vec![
                    "body".to_string(),
                    "id".to_string(),
                    "name".to_string(),
                    "total_medals".to_string(),
                    "unique_id".to_string(),
                ],
                ..Default::default()
            }
        }

        /// UDS Configuration: UDS WITH continent field
        /// Fields: body, continent, id, name, total_medals, unique_id
        pub(super) fn uds_with_continent() -> StreamSettings {
            StreamSettings {
                defined_schema_fields: vec![
                    "body".to_string(),
                    "continent".to_string(),
                    "id".to_string(),
                    "name".to_string(),
                    "total_medals".to_string(),
                    "unique_id".to_string(),
                ],
                ..Default::default()
            }
        }

        /// Initialize test context with schemas and UDS settings
        pub(super) async fn init_test_context(
            test_name: &str,
            oly_uds: StreamSettings,
            test1_uds: StreamSettings,
        ) -> TestContext {
            let org_id = format!("test_org_{}", test_name);
            let stream_type = StreamType::Logs;

            let cache_key_oly = format!("{}/{}/{}", org_id, stream_type, "oly");
            let cache_key_test1 = format!("{}/{}/{}", org_id, stream_type, "test1");

            // Setup schemas
            {
                let mut w = STREAM_SCHEMAS_LATEST.write().await;
                w.insert(
                    cache_key_oly.clone(),
                    SchemaCache::new(create_olympic_schema()),
                );
                w.insert(
                    cache_key_test1.clone(),
                    SchemaCache::new(create_olympic_schema()),
                );
            }

            // Setup UDS settings
            infra::schema::put_stream_settings_batch(vec![
                (cache_key_oly.clone(), std::sync::Arc::new(oly_uds)),
                (cache_key_test1.clone(), std::sync::Arc::new(test1_uds)),
            ])
            .await;

            TestContext {
                org_id,
                stream_type,
                cache_key_oly,
                cache_key_test1,
            }
        }

        // ========================================================================
        // Test 1: Basic SELECT Queries
        // ========================================================================

        #[tokio::test]
        async fn test_basic_select_no_uds() {
            let ctx = init_test_context(
                "basic_no_uds",
                uds_empty(), // oly: no UDS
                uds_empty(), // test1: no UDS
            )
            .await;

            let sql = r#"SELECT continent FROM "oly""#;
            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Should PASS: no UDS restrictions
            println!("Basic SELECT (no UDS): {:?}", result);
            assert!(result.is_ok(), "Should pass when no UDS is defined");
        }

        #[tokio::test]
        async fn test_basic_select_old_uds_without_continent() {
            let ctx =
                init_test_context("basic_old_uds", uds_without_continent(), uds_empty()).await;

            let sql = r#"SELECT continent FROM "oly""#;
            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Should FAIL: continent not in old UDS
            println!("Basic SELECT (old UDS, no continent): {:?}", result);
            assert!(result.is_err(), "Should fail when field not in UDS");

            let err_msg = format!("{:?}", result.unwrap_err());
            assert!(err_msg.contains("continent") && err_msg.contains("User-Defined Schema"));
        }

        #[tokio::test]
        async fn test_basic_select_new_uds_with_continent() {
            let ctx = init_test_context(
                "basic_new_uds",
                uds_with_continent(), // oly: new UDS WITH continent
                uds_empty(),
            )
            .await;

            let sql = r#"SELECT continent FROM "oly""#;
            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Should PASS: continent is in new UDS
            println!("Basic SELECT (new UDS with continent): {:?}", result);
            assert!(result.is_ok(), "Should pass when field is in UDS");
        }

        // ========================================================================
        // Test 2: JOIN Queries
        // ========================================================================

        #[tokio::test]
        async fn test_join_both_no_uds() {
            let ctx = init_test_context(
                "join_both_no_uds",
                uds_empty(), // oly: no UDS
                uds_empty(), // test1: no UDS
            )
            .await;

            let sql = r#"SELECT a.continent AS "oly_continent", b.continent AS "test1_continent"
FROM "oly" AS a
JOIN "test1" AS b ON a._timestamp = b._timestamp"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;
            let result_test1 =
                validate_query_fields(&ctx.org_id, &["test1"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Both should PASS: no UDS restrictions
            println!(
                "JOIN (both no UDS) - oly: {:?}, test1: {:?}",
                result_oly, result_test1
            );
            assert!(
                result_oly.is_ok() && result_test1.is_ok(),
                "Should pass when no UDS"
            );
        }

        #[tokio::test]
        async fn test_join_oly_old_uds_test1_no_uds() {
            let ctx = init_test_context(
                "join_mixed_uds",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),             // test1: no UDS
            )
            .await;

            let sql = r#"SELECT a.continent AS "oly_continent", b.continent AS "test1_continent"
FROM "oly" AS a
JOIN "test1" AS b ON a._timestamp = b._timestamp"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;
            let result_test1 =
                validate_query_fields(&ctx.org_id, &["test1"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion uses STRICT validation: oly.continent not in UDS should fail
            assert!(
                result_oly.is_err(),
                "Should fail when field not in oly's UDS"
            );
            assert!(
                result_test1.is_ok(),
                "Should pass for test1 (no UDS restrictions)"
            );
        }

        // The cloud build checks the org's trial period first, which answers before validation.
        #[cfg(not(feature = "cloud"))]
        #[tokio::test]
        async fn test_multi_search_validates_the_second_stream_of_a_join() {
            use axum::extract::{Json, Path, Query};
            use openobserve_api_common::extractors::Headers;
            use openobserve_core::auth::UserEmail;

            let ctx = init_test_context(
                "multi_second_stream_uds",
                uds_empty(),             // oly: no UDS
                uds_without_continent(), // test1: UDS WITHOUT continent
            )
            .await;

            let sql = r#"SELECT a.continent, b.continent AS c2 FROM "oly" AS a JOIN "test1" AS b ON a._timestamp = b._timestamp"#;
            let body = serde_json::json!({"sql": [{"sql": sql}], "start_time": 1, "end_time": 2});
            let req = serde_json::from_value(body).unwrap();
            let url = hashbrown::HashMap::from([("validate".to_string(), "true".to_string())]);
            let resp = crate::search::multi_streams::search_multi(
                Path(ctx.org_id.clone()),
                Query(url),
                Headers(UserEmail {
                    user_id: "user@example.com".to_string(),
                }),
                axum::http::HeaderMap::new(),
                Json(req),
            )
            .await;
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();

            ctx.cleanup().await;

            let body = String::from_utf8_lossy(&body);
            assert!(body.contains("\"code\":20004"), "{body}");
        }

        #[tokio::test]
        async fn test_join_both_new_uds() {
            let ctx = init_test_context(
                "join_both_new_uds",
                uds_with_continent(), // oly: new UDS WITH continent
                uds_with_continent(), // test1: new UDS WITH continent
            )
            .await;

            let sql = r#"SELECT a.continent AS "oly_continent", b.continent AS "test1_continent"
FROM "oly" AS a
JOIN "test1" AS b ON a._timestamp = b._timestamp"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;
            let result_test1 =
                validate_query_fields(&ctx.org_id, &["test1"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Should PASS: both have continent in UDS (aligns with DataFusion)
            assert!(
                result_oly.is_ok() && result_test1.is_ok(),
                "Should pass when field in both UDS"
            );
        }

        #[tokio::test]
        async fn test_join_mixed_fields() {
            let ctx = init_test_context(
                "join_mixed_fields",
                uds_without_continent(), // oly: has 'name' in UDS, not 'continent'
                uds_empty(),             // test1: no UDS
            )
            .await;

            let sql = r#"SELECT a.name, a.continent, b.continent
FROM "oly" AS a
JOIN "test1" AS b ON a._timestamp = b._timestamp"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // Should FAIL: a.continent not in oly UDS (DataFusion strict validation)
            assert!(result_oly.is_err(), "Should fail when any field not in UDS");
        }

        // ========================================================================
        // Test 3: Subquery Tests
        // ========================================================================

        #[tokio::test]
        async fn test_subquery_field_in_where_not_in_uds() {
            let ctx = init_test_context(
                "subquery_where",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),             // test1: no UDS
            )
            .await;

            let sql = r#"SELECT a.name
FROM "oly" AS a
WHERE a.continent IN (
    SELECT b.continent FROM "test1" AS b
)"#;

            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: a.continent not in UDS should fail
            assert!(
                result.is_err(),
                "Should fail when WHERE clause uses field not in UDS"
            );
        }

        #[tokio::test]
        async fn test_subquery_in_select_not_in_uds() {
            let ctx = init_test_context(
                "subquery_select",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),
            )
            .await;

            let sql = r#"SELECT
    a.name,
    (SELECT COUNT(*) FROM "test1" WHERE continent = a.continent) as match_count
FROM "oly" AS a"#;

            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: a.continent not in UDS should fail
            assert!(
                result.is_err(),
                "Should fail when subquery references field not in UDS"
            );
        }

        // ========================================================================
        // Test 4: CTE Tests
        // ========================================================================

        #[tokio::test]
        async fn test_cte_field_not_in_uds() {
            let ctx = init_test_context(
                "cte_basic",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),
            )
            .await;

            let sql = r#"WITH oly_data AS (
    SELECT _timestamp, continent
    FROM "oly"
)
SELECT continent, COUNT(*) as cnt
FROM oly_data
GROUP BY continent"#;

            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: continent not in UDS should fail
            assert!(
                result.is_err(),
                "Should fail when CTE uses field not in UDS"
            );
        }

        #[tokio::test]
        async fn test_cte_with_join() {
            let ctx = init_test_context(
                "cte_join",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),             // test1: no UDS
            )
            .await;

            let sql = r#"WITH oly_continents AS (
    SELECT continent, _timestamp FROM "oly"
),
test1_continents AS (
    SELECT continent, _timestamp FROM "test1"
)
SELECT a.continent, b.continent
FROM oly_continents AS a
JOIN test1_continents AS b ON a._timestamp = b._timestamp"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;
            let result_test1 =
                validate_query_fields(&ctx.org_id, &["test1"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: oly's continent not in UDS should fail
            assert!(
                result_oly.is_err(),
                "Should fail when CTE references field not in oly's UDS"
            );
            assert!(
                result_test1.is_ok(),
                "Should pass for test1 (no UDS restrictions)"
            );
        }

        // ========================================================================
        // Test 5: UNION Tests
        // ========================================================================

        #[tokio::test]
        async fn test_union_oly_old_uds_test1_no_uds() {
            let ctx = init_test_context(
                "union_mixed",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),             // test1: no UDS
            )
            .await;

            let sql = r#"SELECT continent FROM "oly"
UNION
SELECT continent FROM "test1""#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;
            let result_test1 =
                validate_query_fields(&ctx.org_id, &["test1"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: validates per-table
            assert!(
                result_oly.is_err(),
                "Should fail when oly's continent not in UDS"
            );
            assert!(
                result_test1.is_ok(),
                "Should pass for test1 (no UDS restrictions)"
            );
        }

        #[tokio::test]
        async fn test_union_all_with_where() {
            let ctx = init_test_context(
                "union_all_where",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),
            )
            .await;

            let sql = r#"SELECT continent FROM "oly" WHERE continent = 'Europe'
UNION ALL
SELECT continent FROM "test1" WHERE continent = 'Asia'"#;

            let result_oly =
                validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: continent not in oly's UDS should fail
            assert!(
                result_oly.is_err(),
                "Should fail when UNION uses field not in UDS"
            );
        }

        // ========================================================================
        // Test 6: Complex Mixed Queries
        // ========================================================================

        #[tokio::test]
        async fn test_complex_cte_join_subquery() {
            let ctx = init_test_context(
                "complex_mixed",
                uds_without_continent(), // oly: old UDS WITHOUT continent
                uds_empty(),
            )
            .await;

            let sql = r#"WITH base_data AS (
    SELECT continent, _timestamp FROM "oly"
)
SELECT
    a.continent,
    b.continent,
    (SELECT COUNT(*) FROM "test1" WHERE continent = a.continent) as match_count
FROM base_data AS a
JOIN "test1" AS b ON a._timestamp = b._timestamp"#;

            let result = validate_query_fields(&ctx.org_id, &["oly"], ctx.stream_type, sql).await;

            ctx.cleanup().await;

            // DataFusion strict validation: continent not in oly's UDS should fail
            assert!(
                result.is_err(),
                "Should fail when complex query uses field not in UDS"
            );
        }
    }
}

// ============================================================================
// Regression test: CTE multi-stream field validation
//
// Bug: validate_query_fields flattened ALL streams' columns and checked them
// against ONE stream's schema. Fields from stream B (e.g. body_type in
// k8s_events) were rejected when validating stream A (default), producing a
// false SearchFieldNotFound error.
//
// This test FAILS on the unfixed code and PASSES after the fix.
// ============================================================================
#[cfg(test)]
mod test_cte_multi_stream_regression {
    use arrow_schema::{DataType, Field, Schema};
    use config::meta::stream::{StreamSettings, StreamType};
    use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

    use super::*;

    #[tokio::test]
    async fn test_cte_join_cross_stream_field_not_rejected() {
        let org_id = "test_cte_regression";
        let st = StreamType::Logs;

        // default stream: pod/container logs — does NOT have body_type
        let default_schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("k8s_cluster", DataType::Utf8, true),
            Field::new("k8s_namespace_name", DataType::Utf8, true),
            Field::new("k8s_pod_name", DataType::Utf8, true),
            Field::new("severity", DataType::Utf8, true),
        ]);

        // k8s_events stream: has body_type — the field the old code falsely rejected
        let k8s_events_schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("body_type", DataType::Utf8, true),
            Field::new("event_name", DataType::Utf8, true),
            Field::new("k8s_cluster", DataType::Utf8, true),
            Field::new("k8s_namespace_name", DataType::Utf8, true),
        ]);

        let key_default = format!("{org_id}/{st}/default");
        let key_k8s = format!("{org_id}/{st}/k8s_events");

        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(key_default.clone(), SchemaCache::new(default_schema));
            w.insert(key_k8s.clone(), SchemaCache::new(k8s_events_schema));
        }
        infra::schema::put_stream_settings_batch(vec![
            (
                key_default.clone(),
                std::sync::Arc::new(StreamSettings::default()),
            ),
            (
                key_k8s.clone(),
                std::sync::Arc::new(StreamSettings::default()),
            ),
        ])
        .await;

        // Exact query shape that triggered the bug in alerts validation
        let sql = r#"
WITH pod_logs AS (
    SELECT DISTINCT k8s_pod_name, k8s_namespace_name, k8s_cluster
    FROM "default"
    WHERE severity = '0'
),
k8s_events_agg AS (
    SELECT e.k8s_cluster, e.k8s_namespace_name, e.event_name, e.body_type
    FROM "k8s_events" e
    INNER JOIN pod_logs p
        ON e.k8s_cluster = p.k8s_cluster
        AND e.k8s_namespace_name = p.k8s_namespace_name
)
SELECT k8s_cluster, k8s_namespace_name, event_name, body_type
FROM k8s_events_agg"#;

        let result = validate_query_fields(org_id, &["default"], st, sql).await;

        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.remove(&key_default);
            w.remove(&key_k8s);
        }
        infra::schema::remove_stream_settings(&key_default).await;
        infra::schema::remove_stream_settings(&key_k8s).await;

        // OLD code: body_type (k8s_events field) checked against default schema → Err
        // FIXED:    only default's fields validated against default schema → Ok
        assert!(
            result.is_ok(),
            "body_type belongs to k8s_events, not default — must not be rejected \
             when validating the default stream. Got: {result:?}"
        );
    }
}
