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

//! The schema steps of an enrichment table upload; a replace records no change row.

use std::collections::HashMap;

use arrow_schema::Schema;
use chrono::Utc;
use common::meta::stream::SchemaEvolution;
use config::{
    meta::stream::StreamType,
    utils::{json, time::BASE_TIME},
};
use infra::schema::SchemaCache;
use schema::{check_for_schema, replacing_content, stream_schema_exists};

/// What `begin_upload` did to the table; its private field keeps callers from making one.
pub(crate) struct Upload {
    replacing: bool,
}

/// Loads the table's schema into `stream_schema_map`; a non-append upload to a table with fields
/// replaces it, so its schema is deleted first, and its database rows unless `fenced`.
pub(crate) async fn begin_upload(
    org_id: &str,
    stream_name: &str,
    append_data: bool,
    fenced: bool,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
) -> Upload {
    let stream_schema = stream_schema_exists(
        org_id,
        stream_name,
        StreamType::EnrichmentTables,
        stream_schema_map,
    )
    .await;
    let replacing = stream_schema.has_fields && !append_data;
    if replacing {
        let time_range = (BASE_TIME.timestamp_micros(), Utc::now().timestamp_micros());
        // A fenced replace deletes its rows in the transaction that writes the new ones.
        super::delete_enrichment_table(
            org_id,
            stream_name,
            StreamType::EnrichmentTables,
            time_range,
            !fenced,
        )
        .await;
        stream_schema_map.remove(stream_name);
    }
    Upload { replacing }
}

/// The upload's schema check; a replace re-creates the schema it deleted, which is no change.
pub(crate) async fn check_upload_schema(
    upload: Upload,
    org_id: &str,
    stream_name: &str,
    stream_schema_map: &mut HashMap<String, SchemaCache>,
    record_vals: Vec<&json::Map<String, json::Value>>,
    timestamp: i64,
) -> anyhow::Result<(SchemaEvolution, Option<Schema>)> {
    let check = check_for_schema(
        org_id,
        stream_name,
        StreamType::EnrichmentTables,
        stream_schema_map,
        record_vals,
        timestamp,
        false,
    );
    if upload.replacing {
        replacing_content(check).await
    } else {
        check.await
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use super::*;

    /// One upload of `{field: "x"}`; returns the table's schema after it.
    async fn upload(stream: &str, field: &str, append_data: bool) -> Schema {
        let mut row = json::Map::new();
        row.insert(field.to_string(), json::Value::String("x".to_string()));
        let mut map = HashMap::new();
        let upload = begin_upload("org1", stream, append_data, false, &mut map).await;
        check_upload_schema(upload, "org1", stream, &mut map, vec![&row], 1)
            .await
            .unwrap();
        map[stream].schema().as_ref().clone()
    }

    #[tokio::test]
    async fn only_the_first_upload_of_a_table_records_its_create() {
        use o2_enterprise::enterprise::common::auditor::capture_changes;

        infra::db::create_table().await.unwrap();
        // A fresh table per case, since the meta store outlives a run.
        let cases = [
            ("first upload", false, false, 1),
            ("replace of an existing table", true, false, 0),
            ("append to a new table", false, true, 1),
        ];
        let capture = capture_changes();
        for (name, existing, append_data, rows) in cases {
            let stream = format!("upload_{}", config::ider::generate_trace_id());
            if existing {
                upload(&stream, "old", false).await;
                capture.take();
            }
            let schema = upload(&stream, "city", append_data).await;
            let got = capture.take();
            assert_eq!(got.len(), rows, "{name}");
            assert!(
                got.iter()
                    .all(|r| r.v2.reason.as_deref() == Some("created by ingestion")),
                "{name}"
            );
            assert!(schema.field_with_name("old").is_err(), "{name}: replaced");
        }
    }
}
