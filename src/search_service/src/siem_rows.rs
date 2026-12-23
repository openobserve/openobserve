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

//! The SIEM rows of `triggers` a search drops for a reader without the Security read permission,
//! decided once where the search arrives, so every entry point and query shape gets it.

use std::sync::{Arc, OnceLock};

use arrow_schema::{FieldRef, Schema};
use config::meta::{
    self_reporting::usage::TRIGGERS_STREAM, sql::TableReferenceExt, stream::StreamType,
};
use futures::future::BoxFuture;
use infra::errors::{Error, ErrorCodes};

use crate::sql::{HiddenRows, Sql};

/// Answers whether the user's searches drop the SIEM rows of `triggers`, for `(org_id, user_id)`.
pub type Resolver = fn(String, String) -> BoxFuture<'static, Result<bool, Error>>;

static RESOLVER: OnceLock<Resolver> = OnceLock::new();

/// Core registers the Security gate here at startup; the search engine cannot depend on it.
pub fn set_resolver(resolver: Resolver) {
    let _ = RESOLVER.set(resolver);
}

/// Hides from `sql` the rows `user_id` may not read; a search with no user is a scheduled run,
/// gated at save.
pub(crate) async fn hide_rows(
    org_id: &str,
    user_id: Option<&str>,
    sql: &mut Sql,
) -> Result<(), Error> {
    if user_id.is_none() || !reads_triggers(sql) {
        return Ok(());
    }
    let stored = infra::schema::get(org_id, TRIGGERS_STREAM, StreamType::Logs).await;
    hide_rows_with(RESOLVER.get().copied(), org_id, user_id, sql, stored).await
}

/// Decided on the stored schema: `sql.schemas` holds only the columns the query names.
async fn hide_rows_with(
    resolver: Option<Resolver>,
    org_id: &str,
    user_id: Option<&str>,
    sql: &mut Sql,
    stored: Result<Schema, Error>,
) -> Result<(), Error> {
    let Some(user_id) = user_id else {
        return Ok(());
    };
    if !reads_triggers(sql) {
        return Ok(());
    }
    let refused = || {
        Error::ErrorCode(ErrorCodes::SearchSecurityReadRequired(
            TRIGGERS_STREAM.to_string(),
        ))
    };
    let marked = match &stored {
        Ok(schema) => siem_rows_predicate(schema).map(|predicate| (schema, predicate)),
        Err(e) => {
            log::warn!(
                "[SECURITY] {org_id}/{TRIGGERS_STREAM} schema unreadable for the row filter: {e}"
            );
            None
        }
    };
    if stored.is_ok() && marked.is_none() {
        return Ok(());
    }
    // Without the gate this server cannot tell who may read the rows, so it reads none.
    let Some(resolver) = resolver else {
        return Err(refused());
    };
    if !resolver(org_id.to_string(), user_id.to_string()).await? {
        return Ok(());
    }
    let Some((schema, predicate)) = marked else {
        return Err(refused());
    };
    let columns: Vec<FieldRef> = siem_mark_columns()
        .filter_map(|name| schema.field_with_name(name).ok())
        .map(|field| Arc::new(field.clone()))
        .collect();
    let hidden = HiddenRows {
        stream: TRIGGERS_STREAM.to_string(),
        stream_type: StreamType::Logs,
        predicate,
    };
    sql.hide_rows(hidden, &columns);
    Ok(())
}

/// By stream identity, so a query naming no SIEM column is still caught.
fn reads_triggers(sql: &Sql) -> bool {
    sql.stream_names.iter().any(|table| {
        table.stream_name() == TRIGGERS_STREAM
            && table.get_stream_type(sql.stream_type) == StreamType::Logs
    })
}

#[cfg(feature = "enterprise")]
fn siem_rows_predicate(schema: &Schema) -> Option<String> {
    o2_enterprise::enterprise::security::history_summary::siem_rows_predicate(schema)
}

/// Without Security no row is a SIEM row.
#[cfg(not(feature = "enterprise"))]
fn siem_rows_predicate(_schema: &Schema) -> Option<String> {
    None
}

#[cfg(feature = "enterprise")]
fn siem_mark_columns() -> impl Iterator<Item = &'static str> {
    o2_enterprise::enterprise::security::history_summary::siem_mark_columns()
}

#[cfg(not(feature = "enterprise"))]
fn siem_mark_columns() -> impl Iterator<Item = &'static str> {
    std::iter::empty()
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use arrow_schema::{DataType, Field};
    use datafusion::common::TableReference;
    use infra::schema::SchemaCache;

    use super::*;

    fn schema(columns: &[&str]) -> Schema {
        Schema::new(
            columns
                .iter()
                .map(|c| Field::new(*c, DataType::Utf8, true))
                .collect::<Vec<_>>(),
        )
    }

    /// A query as `Sql::new` leaves it: each table's schema holds only the columns it names.
    fn sql(tables: &[(&str, &[&str])]) -> Sql {
        let mut schemas = hashbrown::HashMap::new();
        for (table, columns) in tables {
            schemas.insert(
                TableReference::from(*table),
                Arc::new(SchemaCache::new(schema(columns))),
            );
        }
        Sql {
            sql: String::new(),
            is_complex: false,
            org_id: "acme".to_string(),
            stream_type: StreamType::Logs,
            stream_names: schemas.keys().cloned().collect(),
            schemas,
            raw_streams: Default::default(),
            hidden_rows: Vec::new(),
            columns: Default::default(),
            aliases: vec![],
            equal_items: Default::default(),
            time_range: (0, 0),
            histogram_interval: None,
            histogram_offset: Some(0),
            timezone: None,
            order_by: vec![],
            sorted_by_time: false,
            limit_clause: None,
        }
    }

    fn stored() -> Result<Schema, Error> {
        Ok(schema(&["_timestamp", "key", "status", "siem", "severity"]))
    }

    fn hides(_: String, _: String) -> BoxFuture<'static, Result<bool, Error>> {
        Box::pin(async { Ok(true) })
    }

    fn shows(_: String, _: String) -> BoxFuture<'static, Result<bool, Error>> {
        Box::pin(async { Ok(false) })
    }

    fn outage(_: String, _: String) -> BoxFuture<'static, Result<bool, Error>> {
        Box::pin(async {
            Err(Error::ErrorCode(ErrorCodes::AuthzUnavailable(
                "timeout".to_string(),
            )))
        })
    }

    fn scan_columns(sql: &Sql) -> Vec<String> {
        let schema = sql.schemas.values().next().unwrap().schema();
        let mut names: Vec<String> = schema.fields().iter().map(|f| f.name().clone()).collect();
        names.sort();
        names
    }

    #[tokio::test]
    async fn a_query_naming_no_siem_column_still_hides_the_siem_rows() {
        let pruned: [&[&str]; 3] = [
            &["_timestamp", "key"],
            &["_timestamp"],
            &["_timestamp", "status"],
        ];
        for columns in pruned {
            let mut sql = sql(&[("triggers", columns)]);
            hide_rows_with(Some(hides), "acme", Some("u"), &mut sql, stored())
                .await
                .unwrap();
            assert_eq!(sql.hidden_rows.len(), 1, "{columns:?}");
            assert_eq!(sql.hidden_rows[0].stream, TRIGGERS_STREAM);
            let scanned = scan_columns(&sql);
            assert!(
                ["siem", "severity"]
                    .iter()
                    .all(|c| scanned.iter().any(|s| s == c)),
                "{columns:?} -> {scanned:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_security_reader_and_a_background_run_keep_every_row() {
        let mut sql = sql(&[("triggers", &["_timestamp", "key"])]);
        hide_rows_with(Some(shows), "acme", Some("u"), &mut sql, stored())
            .await
            .unwrap();
        assert!(sql.hidden_rows.is_empty());
        assert_eq!(scan_columns(&sql), ["_timestamp", "key"]);
        let unasked: Resolver = |_, _| panic!("asked");
        hide_rows_with(Some(unasked), "acme", None, &mut sql, stored())
            .await
            .unwrap();
        assert!(sql.hidden_rows.is_empty());
    }

    #[tokio::test]
    async fn only_a_logs_triggers_stream_with_siem_columns_asks() {
        let unasked: Resolver = |_, _| panic!("asked");
        for (mut sql, stored) in [
            (sql(&[("other", &["key"])]), stored()),
            (sql(&[("metrics.triggers", &["key"])]), stored()),
            (
                sql(&[("triggers", &["key"])]),
                Ok(schema(&["key", "status"])),
            ),
        ] {
            hide_rows_with(Some(unasked), "acme", Some("u"), &mut sql, stored)
                .await
                .unwrap();
            assert!(sql.hidden_rows.is_empty());
        }
    }

    #[tokio::test]
    async fn every_unanswerable_case_refuses() {
        let read_failed = || Err(Error::Message("schema store down".to_string()));
        let mut plain = sql(&[("triggers", &["key"])]);
        let err = hide_rows_with(None, "acme", Some("u"), &mut plain, stored())
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 403);
        let err = hide_rows_with(Some(outage), "acme", Some("u"), &mut plain, stored())
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 503);
        let err = hide_rows_with(Some(hides), "acme", Some("u"), &mut plain, read_failed())
            .await
            .unwrap_err();
        assert_eq!(err.http_status(), 403);
        hide_rows_with(Some(shows), "acme", Some("u"), &mut plain, read_failed())
            .await
            .unwrap();
        assert!(plain.hidden_rows.is_empty());
    }

    #[tokio::test]
    async fn a_cte_over_triggers_is_hidden_and_plans_end_to_end() {
        let org = "siem_rows_cte";
        let stored = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("marker", DataType::Utf8, true),
            Field::new("siem", DataType::Boolean, true),
            Field::new("severity", DataType::Utf8, true),
        ]);
        infra::db_init().await.unwrap();
        infra::schema::merge(org, TRIGGERS_STREAM, StreamType::Logs, &stored, Some(1))
            .await
            .unwrap();
        let query = proto::cluster_rpc::SearchQuery {
            sql: r#"WITH t AS (SELECT _timestamp, marker FROM "triggers") SELECT marker FROM t"#
                .to_string(),
            start_time: 1,
            end_time: 2_000_000_000_000_000,
            size: 100,
            ..Default::default()
        };
        let mut sql = Sql::new(&query, org, StreamType::Logs, None).await.unwrap();
        hide_rows_with(Some(hides), org, Some("u"), &mut sql, Ok(stored))
            .await
            .unwrap();
        assert_eq!(sql.hidden_rows.len(), 1);
        let sql = Arc::new(sql);
        let req = crate::datafusion::request::PartitionRequest {
            limit: 100,
            ..Default::default()
        };
        let ctx = crate::datafusion::context::SearchContextBuilder::new()
            .build(&req, &sql)
            .await
            .unwrap();
        crate::datafusion::context::register_table(&ctx, &sql)
            .await
            .unwrap();
        let plan = crate::datafusion::optimizer::create_physical_plan(&ctx, &sql.sql, false)
            .await
            .unwrap();
        let plan = datafusion::physical_plan::displayable(plan.as_ref())
            .indent(false)
            .to_string();
        assert!(plan.contains("NOT") && plan.contains("siem"), "{plan}");
    }

    #[test]
    fn the_row_filter_does_not_grow_the_search_future() {
        // 10 240 bytes in debug with and without the row filter; debug polls copy futures by value.
        const SEARCH_FUTURE_MAX: usize = 12 * 1024;
        let input =
            crate::input::SearchInput::new("t", "acme", StreamType::Logs, Default::default());
        let search = crate::search(input);
        assert!(
            std::mem::size_of_val(&search) <= SEARCH_FUTURE_MAX,
            "search future is {} bytes",
            std::mem::size_of_val(&search)
        );
        let mut sql = sql(&[("triggers", &["key"])]);
        let hide = hide_rows("acme", Some("u"), &mut sql);
        assert!(std::mem::size_of_val(&hide) <= 1024);
    }

    #[test]
    fn a_filtered_search_has_its_own_cache_digest() {
        let mut filtered = sql(&[("triggers", &["key", "severity"])]);
        let plain = filtered.redaction_digest();
        filtered.hidden_rows = vec![HiddenRows {
            stream: TRIGGERS_STREAM.to_string(),
            stream_type: StreamType::Logs,
            predicate: "(severity IS NOT NULL)".to_string(),
        }];
        let digest = filtered.redaction_digest();
        assert_ne!(digest, plain);
        assert!(digest.unwrap().contains("hide=logs/triggers:"));
    }
}
