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

//! Indicator adds and removals on a threat-intel list, applied to its stored rows on the server.

use axum::{Json, extract::Path, response::Response};
use config::{meta::stream::StreamType, utils::schema::format_stream_name};
use o2_enterprise::enterprise::security::intel::{
    is_intel_list,
    lists::{
        AddIndicatorsRequest, LIST_COLUMNS, ListWriteError, ListWriteResponse,
        RemoveIndicatorsRequest, Row, data_columns, plan_add, plan_remove,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail, authz::unavailable::require_permission, security::INTEL_LIST_REFUSED,
};
use tokio::sync::OwnedMutexGuard;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const LIST_LOCK_PREFIX: &str = "/security/intel/lists/";

/// Where list writes read and store a table; tests use an in-memory one.
pub(crate) trait ListStore {
    /// The stored columns, or `None` when the table does not exist.
    async fn columns(&self, org_id: &str, table: &str) -> anyhow::Result<Option<Vec<String>>>;
    /// A table fed from a URL is rewritten by its feed, so edits to it would not last.
    async fn is_feed(&self, org_id: &str, table: &str) -> anyhow::Result<bool>;
    /// Every stored row with every column.
    async fn read(&self, org_id: &str, table: &str) -> anyhow::Result<Vec<Row>>;
    async fn write(
        &self,
        org_id: &str,
        table: &str,
        rows: Vec<Row>,
        append: bool,
    ) -> Result<(), Response>;
}

/// The enrichment-table storage the upload endpoint writes through.
struct StoredTables;

impl ListStore for StoredTables {
    async fn columns(&self, org_id: &str, table: &str) -> anyhow::Result<Option<Vec<String>>> {
        let schema = infra::schema::get(org_id, table, StreamType::EnrichmentTables).await?;
        let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
        Ok((!names.is_empty()).then(|| data_columns(names)))
    }

    async fn is_feed(&self, org_id: &str, table: &str) -> anyhow::Result<bool> {
        Ok(!db::enrichment_table::get_url_jobs_for_table(org_id, table)
            .await?
            .is_empty())
    }

    async fn read(&self, org_id: &str, table: &str) -> anyhow::Result<Vec<Row>> {
        let values = enrichment_data::enrichment::get_enrichment_table_inner(org_id, table, false)
            .await?
            .to_json()?;
        Ok(values
            .iter()
            .filter_map(|value| value.as_object().cloned())
            .collect())
    }

    async fn write(
        &self,
        org_id: &str,
        table: &str,
        rows: Vec<Row>,
        append: bool,
    ) -> Result<(), Response> {
        match enrichment_data::enrichment_table::save_enrichment_data(org_id, table, rows, append)
            .await
        {
            Ok(res) if res.status().is_success() => Ok(()),
            Ok(res) => Err(res),
            Err(e) => Err(MetaHttpResponse::internal_error(e)),
        }
    }
}

/// Holds one list's write lock across nodes, so no write is planned from a stale read.
#[must_use = "the list lock must be released"]
struct ListLock {
    held: HeldLock,
}

impl ListLock {
    async fn acquire(org_id: &str, table: &str) -> anyhow::Result<Self> {
        let key = format!("{LIST_LOCK_PREFIX}{org_id}/{table}");
        // The distributed lock is a no-op in local mode, where requests still run concurrently.
        let held = if config::get_config().common.local_mode {
            HeldLock::Local(infra::local_lock::lock(&key).await?.lock_owned().await)
        } else {
            HeldLock::Distributed(infra::dist_lock::lock(&key, 0).await?)
        };
        Ok(Self { held })
    }

    async fn release(self) {
        match self.held {
            HeldLock::Local(guard) => drop(guard),
            HeldLock::Distributed(locker) => {
                if let Err(e) = infra::dist_lock::unlock(&locker).await {
                    log::error!("[SECURITY] releasing a threat-intel list lock: {e}");
                }
            }
        }
    }
}

enum HeldLock {
    Local(OwnedMutexGuard<bool>),
    Distributed(Option<infra::dist_lock::Locker>),
}

enum Edit<'a> {
    Add(&'a AddIndicatorsRequest, String),
    Remove(&'a RemoveIndicatorsRequest),
}

/// Appends indicators to a hand-kept list, creating it if needed, and skips those it holds.
pub async fn add_indicators(
    Path((org_id, table)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<AddIndicatorsRequest>,
) -> Response {
    let table = match authorize(&org_id, &user_email.user_id, &table, "POST").await {
        Ok(table) => table,
        Err(res) => return res,
    };
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    write_list(&StoredTables, &org_id, &table, Edit::Add(&req, now)).await
}

/// Removes every row holding one of the indicators; the list's other rows and columns stay.
pub async fn remove_indicators(
    Path((org_id, table)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<RemoveIndicatorsRequest>,
) -> Response {
    let table = match authorize(&org_id, &user_email.user_id, &table, "DELETE").await {
        Ok(table) => table,
        Err(res) => return res,
    };
    write_list(&StoredTables, &org_id, &table, Edit::Remove(&req)).await
}

/// The stored table name, once the caller may change this intel list's rows.
async fn authorize(
    org_id: &str,
    user_id: &str,
    table: &str,
    security_method: &str,
) -> Result<String, Response> {
    super::guard_security(org_id, user_id, security_method, true, INTEL_LIST_REFUSED).await?;
    let table = format_stream_name(table.trim().to_string());
    if !is_intel_list(&table) {
        return Err(MetaHttpResponse::bad_request(format!(
            "{table} is not a threat-intel list"
        )));
    }
    let exists = StoredTables
        .columns(org_id, &table)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .is_some();
    // The upload endpoint asks for the same enrichment right, so this path grants no more.
    let allowed = if exists {
        openobserve_core::auth::try_check_permissions(
            &table,
            org_id,
            user_id,
            "enrichment_tables",
            "PUT",
            None,
            false,
            false,
            true,
        )
        .await
    } else {
        openobserve_core::auth::try_check_permissions(
            org_id,
            org_id,
            user_id,
            "enrichment_tables",
            "POST",
            None,
            true,
            false,
            false,
        )
        .await
    };
    require_permission(allowed, "Unauthorized Access")?;
    Ok(table)
}

async fn write_list<S: ListStore>(
    store: &S,
    org_id: &str,
    table: &str,
    edit: Edit<'_>,
) -> Response {
    let lock = match ListLock::acquire(org_id, table).await {
        Ok(lock) => lock,
        Err(e) => {
            return MetaHttpResponse::service_unavailable(format!(
                "Threat-intel list {table} is busy, try again: {e}"
            ));
        }
    };
    let res = write_locked(store, org_id, table, edit).await;
    lock.release().await;
    res
}

async fn write_locked<S: ListStore>(
    store: &S,
    org_id: &str,
    table: &str,
    edit: Edit<'_>,
) -> Response {
    let stored = match store.columns(org_id, table).await {
        Ok(stored) => stored,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    match store.is_feed(org_id, table).await {
        Ok(false) => {}
        Ok(true) => {
            return MetaHttpResponse::conflict(format!(
                "Threat-intel list {table} is fed from a URL; its next fetch would undo this edit"
            ));
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    }
    let (columns, rows) = match (stored, &edit) {
        (Some(columns), _) => match store.read(org_id, table).await {
            Ok(rows) => (columns, rows),
            Err(e) => {
                return MetaHttpResponse::service_unavailable(format!(
                    "Threat-intel list {table} could not be read: {e}"
                ));
            }
        },
        (None, Edit::Add(..)) => (LIST_COLUMNS.map(str::to_string).to_vec(), vec![]),
        (None, Edit::Remove(_)) => {
            return MetaHttpResponse::not_found(format!("Threat-intel list {table} not found"));
        }
    };
    // An add appends, so a short read can never drop stored rows; only a removal rewrites.
    let planned = match edit {
        Edit::Add(req, now) => plan_add(&rows, &columns, req, &now).map(|p| (p, true)),
        Edit::Remove(req) => plan_remove(&rows, &columns, req).map(|p| (p, false)),
    };
    let ((planned_rows, res), append) = match planned {
        Ok(planned) => planned,
        Err(e) => return refusal(e),
    };
    if planned_rows.is_empty() {
        return MetaHttpResponse::json::<ListWriteResponse>(res);
    }
    let Err(failed) = store.write(org_id, table, planned_rows, append).await else {
        return MetaHttpResponse::json::<ListWriteResponse>(res);
    };
    if append {
        return failed;
    }
    restore(store, org_id, table, &columns, &rows, failed).await
}

/// Writes the rows read before a failed rewrite back, since the rewrite may have deleted them.
async fn restore<S: ListStore>(
    store: &S,
    org_id: &str,
    table: &str,
    columns: &[String],
    original: &[Row],
    failed: Response,
) -> Response {
    let status = failed.status();
    let rows = original
        .iter()
        .map(|row| {
            columns
                .iter()
                .map(|c| {
                    let value = row
                        .get(c)
                        .filter(|v| !v.is_null())
                        .cloned()
                        .unwrap_or_else(|| serde_json::Value::String(String::new()));
                    (c.clone(), value)
                })
                .collect()
        })
        .collect();
    match store.write(org_id, table, rows, false).await {
        Ok(()) => MetaHttpResponse::internal_error(format!(
            "Removing from threat-intel list {table} failed ({status}); the list was restored unchanged"
        )),
        Err(again) => {
            log::error!(
                "[SECURITY] restoring threat-intel list {org_id}/{table} failed ({}) after a failed rewrite ({status})",
                again.status()
            );
            MetaHttpResponse::internal_error(format!(
                "Removing from threat-intel list {table} failed ({status}) and restoring it also failed; re-import the list"
            ))
        }
    }
}

fn refusal(e: ListWriteError) -> Response {
    match e {
        ListWriteError::NotFound => MetaHttpResponse::not_found(e),
        e => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Mutex, time::Duration};

    use axum::{body::to_bytes, http::StatusCode};
    use o2_enterprise::enterprise::security::intel::{IndicatorType, ParsedIndicator};
    use serde_json::{Value, json};

    use super::*;

    /// A table's columns and rows.
    type Table = (Vec<String>, Vec<Row>);

    /// Tables in memory; a read waits, so an unserialized pair of writes would interleave.
    #[derive(Default)]
    struct Memory {
        tables: Mutex<HashMap<String, Table>>,
        feeds: Vec<String>,
        writes: Mutex<Vec<bool>>,
        /// How many of the next writes fail after deleting the table, as a broken replace would.
        failing: Mutex<usize>,
    }

    impl Memory {
        fn with(table: &str, columns: &[&str], rows: Value) -> Self {
            let rows = rows
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r.as_object().unwrap().clone())
                .collect();
            let columns = columns.iter().map(|c| c.to_string()).collect();
            let memory = Self::default();
            memory
                .tables
                .lock()
                .unwrap()
                .insert(table.to_string(), (columns, rows));
            memory
        }

        fn rows(&self, table: &str) -> Vec<Row> {
            self.tables.lock().unwrap()[table].1.clone()
        }
    }

    impl ListStore for Memory {
        async fn columns(&self, _org: &str, table: &str) -> anyhow::Result<Option<Vec<String>>> {
            Ok(self.tables.lock().unwrap().get(table).map(|t| t.0.clone()))
        }

        async fn is_feed(&self, _org: &str, table: &str) -> anyhow::Result<bool> {
            Ok(self.feeds.iter().any(|f| f == table))
        }

        async fn read(&self, _org: &str, table: &str) -> anyhow::Result<Vec<Row>> {
            let rows = self.rows(table);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(rows)
        }

        async fn write(
            &self,
            _org: &str,
            table: &str,
            rows: Vec<Row>,
            append: bool,
        ) -> Result<(), Response> {
            self.writes.lock().unwrap().push(append);
            let mut failing = self.failing.lock().unwrap();
            if *failing > 0 {
                *failing -= 1;
                if !append && let Some(t) = self.tables.lock().unwrap().get_mut(table) {
                    t.1.clear();
                }
                return Err(MetaHttpResponse::internal_error("storage down"));
            }
            drop(failing);
            let mut tables = self.tables.lock().unwrap();
            let columns = rows.first().map(|r| r.keys().cloned().collect());
            let stored = &mut tables
                .entry(table.to_string())
                .or_insert_with(|| (columns.unwrap_or_default(), vec![]))
                .1;
            if !append {
                stored.clear();
            }
            stored.extend(rows);
            Ok(())
        }
    }

    fn add(values: &[&str]) -> AddIndicatorsRequest {
        serde_json::from_value(json!({
            "indicators": values.iter().map(|v| json!({"indicator": v})).collect::<Vec<_>>()
        }))
        .unwrap()
    }

    fn remove(indicator: &str, kind: IndicatorType) -> RemoveIndicatorsRequest {
        RemoveIndicatorsRequest {
            indicators: vec![ParsedIndicator {
                indicator: indicator.to_string(),
                kind,
            }],
        }
    }

    fn list() -> Memory {
        Memory::with(
            "ioc_list",
            &["indicator", "type", "note"],
            json!([
                {"indicator": "1.2.3.4", "type": "ip", "note": "keep me", "_timestamp": 1},
                {"indicator": "5.6.7.8", "type": "ip", "note": "drop me", "_timestamp": 1},
            ]),
        )
    }

    fn indicators(rows: &[Row]) -> Vec<&str> {
        rows.iter()
            .map(|r| r["indicator"].as_str().unwrap())
            .collect()
    }

    async fn body(res: Response) -> Value {
        serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn test_add_appends_new_rows_and_keeps_the_stored_ones() {
        let store = list();
        let edit = Edit::Add(&add(&["9.9.9.9", "1.2.3.4"]), "now".into());
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::OK);
        let got = body(res).await;
        assert_eq!(
            (got["added"].clone(), got["duplicates"].clone()),
            (json!(1), json!(1))
        );
        assert_eq!(*store.writes.lock().unwrap(), vec![true]);
        let rows = store.rows("ioc_list");
        assert_eq!(indicators(&rows), ["1.2.3.4", "5.6.7.8", "9.9.9.9"]);
        assert_eq!(rows[0]["note"], "keep me");
        assert_eq!(rows[2]["note"], "");
    }

    #[tokio::test]
    async fn test_remove_rewrites_without_the_indicator_and_keeps_every_column() {
        let store = list();
        let edit = Edit::Remove(&remove("5.6.7.8", IndicatorType::Ip));
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(*store.writes.lock().unwrap(), vec![false]);
        let rows = store.rows("ioc_list");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["note"], "keep me");
        assert_eq!(
            rows[0].keys().collect::<Vec<_>>(),
            ["indicator", "type", "note"]
        );
    }

    #[tokio::test]
    async fn test_concurrent_add_and_remove_keep_both_effects() {
        let store = list();
        let adding = add(&["9.9.9.9"]);
        let removing = remove("5.6.7.8", IndicatorType::Ip);
        let (added, removed) = tokio::join!(
            write_list(&store, "org", "ioc_list", Edit::Add(&adding, "now".into())),
            write_list(&store, "org", "ioc_list", Edit::Remove(&removing)),
        );
        assert_eq!(
            (added.status(), removed.status()),
            (StatusCode::OK, StatusCode::OK)
        );
        let mut got = indicators(&store.rows("ioc_list"))
            .into_iter()
            .map(str::to_string)
            .collect::<Vec<_>>();
        got.sort();
        assert_eq!(got, ["1.2.3.4", "9.9.9.9"]);
    }

    #[tokio::test]
    async fn test_a_feed_or_missing_list_is_refused_without_a_write() {
        let mut feed = list();
        feed.feeds.push("ioc_list".into());
        let edit = Edit::Add(&add(&["9.9.9.9"]), "now".into());
        let res = write_list(&feed, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert!(feed.writes.lock().unwrap().is_empty());

        let store = list();
        let edit = Edit::Remove(&remove("5.6.7.8", IndicatorType::Ip));
        let res = write_list(&store, "org", "ioc_other", edit).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(store.writes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_add_creates_a_missing_list_with_the_intel_columns() {
        let store = Memory::default();
        let edit = Edit::Add(&add(&["9.9.9.9"]), "now".into());
        let res = write_list(&store, "org", "ioc_new", edit).await;
        assert_eq!(res.status(), StatusCode::OK);
        let rows = store.rows("ioc_new");
        assert_eq!(rows[0].keys().collect::<Vec<_>>(), LIST_COLUMNS);
        assert_eq!(rows[0]["added_at"], "now");
    }

    #[tokio::test]
    async fn test_a_failed_rewrite_puts_the_original_rows_back() {
        let store = list();
        let before = store.rows("ioc_list");
        *store.failing.lock().unwrap() = 1;
        let edit = Edit::Remove(&remove("5.6.7.8", IndicatorType::Ip));
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(
            body(res).await["message"]
                .as_str()
                .unwrap()
                .contains("restored unchanged")
        );
        assert_eq!(*store.writes.lock().unwrap(), vec![false, false]);
        let after = store.rows("ioc_list");
        assert_eq!(indicators(&after), indicators(&before));
        assert_eq!(after[1]["note"], "drop me");
        assert!(!after[0].contains_key("_timestamp"));
    }

    #[tokio::test]
    async fn test_a_failed_restore_says_the_list_needs_re_importing() {
        let store = list();
        *store.failing.lock().unwrap() = 2;
        let edit = Edit::Remove(&remove("5.6.7.8", IndicatorType::Ip));
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(
            body(res).await["message"]
                .as_str()
                .unwrap()
                .contains("restoring it also failed")
        );
    }

    #[tokio::test]
    async fn test_a_failed_append_is_not_rewritten() {
        let store = list();
        *store.failing.lock().unwrap() = 1;
        let edit = Edit::Add(&add(&["9.9.9.9"]), "now".into());
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(*store.writes.lock().unwrap(), vec![true]);
        assert_eq!(indicators(&store.rows("ioc_list")), ["1.2.3.4", "5.6.7.8"]);
    }

    #[tokio::test]
    async fn test_invalid_and_unknown_indicators_write_nothing() {
        let store = list();
        let res = write_list(
            &store,
            "org",
            "ioc_list",
            Edit::Add(&add(&["nope"]), "now".into()),
        )
        .await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let edit = Edit::Remove(&remove("9.9.9.9", IndicatorType::Ip));
        let res = write_list(&store, "org", "ioc_list", edit).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let res = write_list(
            &store,
            "org",
            "ioc_list",
            Edit::Add(&add(&["1.2.3.4"]), "now".into()),
        )
        .await;
        assert_eq!(body(res).await["added"], 0);
        assert!(store.writes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_writes_need_the_security_grant_and_an_intel_list() {
        let user = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&user, &["GET"]);
        let res = authorize("org", &user, "ioc_list", "POST")
            .await
            .unwrap_err();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        super::super::tests::grant(&user, &["GET", "POST"]);
        let res = authorize("org", &user, "ioc_list", "DELETE")
            .await
            .unwrap_err();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let res = authorize("org", &user, "geoip", "POST").await.unwrap_err();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }
}
