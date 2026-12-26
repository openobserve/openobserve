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

use std::{future::Future, sync::Arc};

use axum::{Json, extract::Path, http::StatusCode, response::Response};
use config::{meta::stream::StreamType, utils::schema::format_stream_name};
use enrichment_data::enrichment_table::write_lock::TableWriteLock;
use o2_enterprise::enterprise::security::intel::{
    ListChange, is_intel_list,
    lists::{
        AddIndicatorsRequest, LIST_COLUMNS, ListWriteError, ListWriteResponse,
        RemoveIndicatorsRequest, Row, check_add, check_remove, data_columns, fingerprints,
        list_indicator, plan_add, plan_remove, stored_rows,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, authz::unavailable::require_permission};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Where list writes read and store a table; tests use an in-memory one.
pub(crate) trait ListStore: Send + Sync + 'static {
    /// The stored columns, or `None` when the table does not exist.
    fn columns(
        &self,
        org_id: &str,
        table: &str,
    ) -> impl Future<Output = anyhow::Result<Option<Vec<String>>>> + Send;
    /// The enrichment right this write needs: edit on a stored table, create for a new one.
    fn may_write(
        &self,
        org_id: &str,
        user_id: &str,
        table: &str,
        exists: bool,
    ) -> impl Future<Output = Result<(), Response>> + Send;
    /// A table fed from a URL is rewritten by its feed, so edits to it would not last.
    fn is_feed(
        &self,
        org_id: &str,
        table: &str,
    ) -> impl Future<Output = anyhow::Result<bool>> + Send;
    /// Every stored row with every column, or an error when the read cannot be confirmed whole.
    fn read(
        &self,
        lock: &TableWriteLock,
        org_id: &str,
        table: &str,
    ) -> impl Future<Output = anyhow::Result<Vec<Row>>> + Send;
    fn write(
        &self,
        lock: &TableWriteLock,
        org_id: &str,
        table: &str,
        rows: Vec<Row>,
        append: bool,
    ) -> impl Future<Output = Result<(), Response>> + Send;
    /// Publishes the cutoff over every stored row, for a write that stores nothing.
    fn reconcile(
        &self,
        lock: &TableWriteLock,
        org_id: &str,
        table: &str,
    ) -> impl Future<Output = Response> + Send;
    /// Records the table as a Security list, so uploads to it keep the list rules.
    fn mark(&self, org_id: &str, table: &str) -> impl Future<Output = anyhow::Result<()>> + Send;
    /// Starts the retro-hunt of the rows an append just stored, as `user_id`.
    fn hunt(&self, org_id: &str, table: &str, user_id: &str, rows: &[Row]);
}

/// The enrichment-table storage the upload endpoint writes through.
struct StoredTables;

impl ListStore for StoredTables {
    async fn columns(&self, org_id: &str, table: &str) -> anyhow::Result<Option<Vec<String>>> {
        let schema = infra::schema::get(org_id, table, StreamType::EnrichmentTables).await?;
        let names: Vec<&str> = schema.fields().iter().map(|f| f.name().as_str()).collect();
        Ok((!names.is_empty()).then(|| data_columns(names)))
    }

    async fn may_write(
        &self,
        org_id: &str,
        user_id: &str,
        table: &str,
        exists: bool,
    ) -> Result<(), Response> {
        // The upload endpoint asks for the same enrichment right, so this path grants no more.
        let allowed = if exists {
            openobserve_core::auth::try_check_permissions(
                table,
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
        require_permission(allowed, "Unauthorized Access")
    }

    async fn is_feed(&self, org_id: &str, table: &str) -> anyhow::Result<bool> {
        Ok(!db::enrichment_table::get_url_jobs_for_table(org_id, table)
            .await?
            .is_empty())
    }

    async fn read(
        &self,
        lock: &TableWriteLock,
        org_id: &str,
        table: &str,
    ) -> anyhow::Result<Vec<Row>> {
        enrichment_data::enrichment_table::snapshot::read_complete_rows(lock, org_id, table).await
    }

    async fn write(
        &self,
        lock: &TableWriteLock,
        org_id: &str,
        table: &str,
        rows: Vec<Row>,
        append: bool,
    ) -> Result<(), Response> {
        match enrichment_data::enrichment_table::save_enrichment_data_under(
            lock, org_id, table, rows, append,
        )
        .await
        {
            Ok(res) if res.status().is_success() => Ok(()),
            Ok(res) => Err(res),
            Err(e) => Err(MetaHttpResponse::internal_error(e)),
        }
    }

    async fn reconcile(&self, lock: &TableWriteLock, org_id: &str, table: &str) -> Response {
        enrichment_data::enrichment_table::reconcile_list(lock, org_id, table).await
    }

    async fn mark(&self, org_id: &str, table: &str) -> anyhow::Result<()> {
        enrichment_data::enrichment_table::list_marker::mark(org_id, table).await
    }

    fn hunt(&self, org_id: &str, table: &str, user_id: &str, rows: &[Row]) {
        let now = config::utils::time::now_micros();
        let added = rows
            .iter()
            .filter_map(|row| list_indicator(|name| cell_text(row.get(name)), now))
            .collect();
        openobserve_core::threat_intel::retro::list_added(org_id, table, user_id, added);
    }
}

/// One list write, owned so it can finish after the request that asked for it goes away.
struct Job {
    org_id: String,
    user_id: String,
    table: String,
    edit: Edit,
}

enum Edit {
    Add(AddIndicatorsRequest, String),
    Remove(RemoveIndicatorsRequest),
}

/// Appends indicators to a hand-kept list, creating it if needed, and skips those it holds.
pub async fn add_indicators(
    Path((org_id, table)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<AddIndicatorsRequest>,
) -> Response {
    let table = match authorize(&org_id, &user_email.user_id, &table, ListChange::Edit).await {
        Ok(table) => table,
        Err(res) => return res,
    };
    if let Err(e) = check_add(&req) {
        return refusal(e);
    }
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let job = Job {
        org_id,
        user_id: user_email.user_id,
        table,
        edit: Edit::Add(req, now),
    };
    write_list(Arc::new(StoredTables), job).await
}

/// Removes every row holding one of the indicators; the list's other rows and columns stay.
pub async fn remove_indicators(
    Path((org_id, table)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<RemoveIndicatorsRequest>,
) -> Response {
    let table = match authorize(
        &org_id,
        &user_email.user_id,
        &table,
        ListChange::RemoveIndicators,
    )
    .await
    {
        Ok(table) => table,
        Err(res) => return res,
    };
    if let Err(e) = check_remove(&req) {
        return refusal(e);
    }
    let job = Job {
        org_id,
        user_id: user_email.user_id,
        table,
        edit: Edit::Remove(req),
    };
    write_list(Arc::new(StoredTables), job).await
}

/// The stored table name, once the caller holds the Security grant for this intel list.
async fn authorize(
    org_id: &str,
    user_id: &str,
    table: &str,
    change: ListChange,
) -> Result<String, Response> {
    super::guard_security(org_id, user_id, change.method(), true, change.refusal()).await?;
    let table = format_stream_name(table.trim().to_string());
    if !is_intel_list(&table) {
        return Err(MetaHttpResponse::bad_request(format!(
            "{table} is not a threat-intel list"
        )));
    }
    Ok(table)
}

/// Runs the write detached, so a dropped request cannot stop it between delete and restore.
async fn write_list<S: ListStore>(store: Arc<S>, job: Job) -> Response {
    tokio::spawn(async move { run(store.as_ref(), &job).await })
        .await
        .unwrap_or_else(|e| {
            MetaHttpResponse::internal_error(format!("Threat-intel list write stopped: {e}"))
        })
}

async fn run<S: ListStore>(store: &S, job: &Job) -> Response {
    let (org_id, table) = (job.org_id.as_str(), job.table.as_str());
    // A removal from a list that does not exist takes no lock, so no lock state is kept for it.
    if matches!(job.edit, Edit::Remove(_)) {
        match store.columns(org_id, table).await {
            Ok(Some(_)) => {}
            Ok(None) => return not_found(table),
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    }
    let lock = match TableWriteLock::acquire(org_id, table).await {
        Ok(lock) => lock,
        Err(e) => {
            return MetaHttpResponse::service_unavailable(format!(
                "Threat-intel list {table} is busy, try again: {e}"
            ));
        }
    };
    let res = locked(store, &lock, job).await;
    lock.release().await;
    res
}

async fn locked<S: ListStore>(store: &S, lock: &TableWriteLock, job: &Job) -> Response {
    let (org_id, table) = (job.org_id.as_str(), job.table.as_str());
    let stored = match store.columns(org_id, table).await {
        Ok(stored) => stored,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let existed = stored.is_some();
    if !existed && matches!(job.edit, Edit::Remove(_)) {
        return not_found(table);
    }
    if let Err(res) = store.may_write(org_id, &job.user_id, table, existed).await {
        return res;
    }
    match store.is_feed(org_id, table).await {
        Ok(false) => {}
        Ok(true) => {
            return MetaHttpResponse::conflict(format!(
                "Threat-intel list {table} is fed from a URL; its next fetch would undo this edit"
            ));
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    }
    let (columns, rows) = match stored {
        Some(columns) => match store.read(lock, org_id, table).await {
            Ok(rows) => (columns, rows),
            Err(e) => {
                return MetaHttpResponse::service_unavailable(format!(
                    "Threat-intel list {table} could not be read in full, so nothing was changed: {e}"
                ));
            }
        },
        None => (LIST_COLUMNS.map(str::to_string).to_vec(), vec![]),
    };
    let planned = match &job.edit {
        Edit::Add(req, now) => plan_add(&rows, &columns, req, now).map(|p| (p, true)),
        Edit::Remove(req) => plan_remove(&rows, &columns, req).map(|p| (p, false)),
    };
    let ((planned_rows, res), append) = match planned {
        Ok(planned) => planned,
        Err(e) => return refusal(e),
    };
    // Nothing to append writes no row, but still shows rows an earlier write left hidden.
    if append && planned_rows.is_empty() {
        let shown = store.reconcile(lock, org_id, table).await;
        if !shown.status().is_success() {
            return shown;
        }
        return MetaHttpResponse::json::<ListWriteResponse>(res);
    }
    let before = fingerprints(&rows);
    let mut expected = fingerprints(&planned_rows);
    if append {
        for (row, n) in &before {
            *expected.entry(row.clone()).or_default() += n;
        }
    }
    // The hunt takes the rows as the list's columns store them, never the duplicates skipped.
    let hunted = append.then(|| planned_rows.clone());
    let written = store.write(lock, org_id, table, planned_rows, append).await;
    // The rows stored are compared cell by cell, so a masked or dropped indicator is not success.
    let after = store
        .read(lock, org_id, table)
        .await
        .map(|now| fingerprints(&now));
    match (written, after) {
        (Ok(()), Ok(now)) if now == expected => {
            if let Some(rows) = hunted {
                store.hunt(org_id, table, &job.user_id, &rows);
            }
            match store.mark(org_id, table).await {
                Ok(()) => MetaHttpResponse::json::<ListWriteResponse>(res),
                Err(e) => MetaHttpResponse::service_unavailable(format!(
                    "Threat-intel list {table} was saved but not recorded as a Security list; \
                     send it again: {e}"
                )),
            }
        }
        (Err(refused), Ok(now)) if now == before => refused,
        (written, after) => {
            let why = match (written, after) {
                (Err(refused), _) => format!("the write failed ({})", refused.status()),
                (Ok(()), Ok(_)) => "the stored rows differ from the rows written".to_string(),
                (Ok(()), Err(e)) => format!("the stored list could not be confirmed: {e}"),
            };
            // Only a replace deleted the stored rows; an append never puts an intact list at risk.
            if existed && !append {
                restore(store, lock, org_id, table, &columns, &rows, &why).await
            } else {
                failed(org_id, table, &why, "the list was not rewritten; check it")
            }
        }
    }
}

/// Writes back the rows read before a failed or unconfirmed write, then confirms them.
async fn restore<S: ListStore>(
    store: &S,
    lock: &TableWriteLock,
    org_id: &str,
    table: &str,
    columns: &[String],
    original: &[Row],
    why: &str,
) -> Response {
    let fail = |outcome: &str| failed(org_id, table, why, outcome);
    let rows = stored_rows(original, columns);
    if let Err(res) = store.write(lock, org_id, table, rows, false).await {
        // The fence refuses a holder whose lock another writer took, whose rows must stay.
        if res.status() == StatusCode::SERVICE_UNAVAILABLE {
            return fail(
                "another writer took the list, so it was not restored; check it and re-import",
            );
        }
        return fail(&format!(
            "restoring it also failed ({}); re-import the list",
            res.status()
        ));
    }
    match store.read(lock, org_id, table).await {
        Ok(now) if fingerprints(&now) == fingerprints(original) => {
            fail("the list was restored unchanged")
        }
        _ => fail("restoring it could not be confirmed; check the list and re-import it"),
    }
}

/// A stored cell as list rules read it.
fn cell_text(value: Option<&serde_json::Value>) -> String {
    match value {
        None | Some(serde_json::Value::Null) => String::new(),
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn failed(org_id: &str, table: &str, why: &str, outcome: &str) -> Response {
    log::error!("[SECURITY] threat-intel list {org_id}/{table}: {why}; {outcome}");
    MetaHttpResponse::internal_error(format!(
        "Editing threat-intel list {table} failed because {why}; {outcome}"
    ))
}

fn not_found(table: &str) -> Response {
    MetaHttpResponse::not_found(format!("Threat-intel list {table} not found"))
}

fn refusal(e: ListWriteError) -> Response {
    match e {
        ListWriteError::NotFound => MetaHttpResponse::not_found(e),
        e => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{
            Mutex,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };

    use axum::body::to_bytes;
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
        failing: AtomicUsize,
        /// How many of the next writes report success but store one row fewer.
        lossy: AtomicUsize,
        unreadable: AtomicBool,
        /// Reads fail once a write ran, as when storage goes down mid-request.
        unreadable_after_write: AtomicBool,
        /// Writes store every indicator masked, as a redaction rule would.
        masking: AtomicBool,
        /// Writes are refused as a stale fence refuses them.
        lock_lost: AtomicBool,
        /// Another writer takes the lock once a write ran, as a takeover mid-edit would.
        lost_after_write: AtomicBool,
        no_edit_right: AtomicBool,
        write_delay_ms: AtomicUsize,
        reconciles: AtomicUsize,
        marked: Mutex<Vec<String>>,
        hunted: Mutex<Vec<Row>>,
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

        fn take(counter: &AtomicUsize) -> bool {
            let mut n = counter.load(Ordering::SeqCst);
            while n > 0 {
                match counter.compare_exchange(n, n - 1, Ordering::SeqCst, Ordering::SeqCst) {
                    Ok(_) => return true,
                    Err(now) => n = now,
                }
            }
            false
        }
    }

    impl ListStore for Memory {
        async fn columns(&self, _org: &str, table: &str) -> anyhow::Result<Option<Vec<String>>> {
            Ok(self.tables.lock().unwrap().get(table).map(|t| t.0.clone()))
        }

        async fn may_write(
            &self,
            _org: &str,
            _user: &str,
            _table: &str,
            exists: bool,
        ) -> Result<(), Response> {
            if exists && self.no_edit_right.load(Ordering::SeqCst) {
                return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
            }
            Ok(())
        }

        async fn is_feed(&self, _org: &str, table: &str) -> anyhow::Result<bool> {
            Ok(self.feeds.iter().any(|f| f == table))
        }

        async fn read(
            &self,
            _lock: &TableWriteLock,
            _org: &str,
            table: &str,
        ) -> anyhow::Result<Vec<Row>> {
            if self.unreadable.load(Ordering::SeqCst) {
                anyhow::bail!("read 2 rows of 3 stored");
            }
            let rows = self.rows(table);
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(rows)
        }

        async fn write(
            &self,
            _lock: &TableWriteLock,
            _org: &str,
            table: &str,
            mut rows: Vec<Row>,
            append: bool,
        ) -> Result<(), Response> {
            if self.lock_lost.load(Ordering::SeqCst) {
                return Err(MetaHttpResponse::service_unavailable(
                    "write lock passed on",
                ));
            }
            self.writes.lock().unwrap().push(append);
            if self.unreadable_after_write.load(Ordering::SeqCst) {
                self.unreadable.store(true, Ordering::SeqCst);
            }
            if self.masking.load(Ordering::SeqCst) {
                for row in &mut rows {
                    row.insert("indicator".into(), json!("[REDACTED]"));
                }
            }
            let delay = self.write_delay_ms.load(Ordering::SeqCst) as u64;
            if !append && let Some(t) = self.tables.lock().unwrap().get_mut(table) {
                t.1.clear();
            }
            tokio::time::sleep(Duration::from_millis(delay)).await;
            if self.lost_after_write.load(Ordering::SeqCst) {
                self.lock_lost.store(true, Ordering::SeqCst);
            }
            if Self::take(&self.failing) {
                return Err(MetaHttpResponse::internal_error("storage down"));
            }
            if Self::take(&self.lossy) {
                rows.pop();
            }
            let mut tables = self.tables.lock().unwrap();
            let columns = rows.first().map(|r| r.keys().cloned().collect());
            tables
                .entry(table.to_string())
                .or_insert_with(|| (columns.unwrap_or_default(), vec![]))
                .1
                .extend(rows);
            Ok(())
        }

        async fn reconcile(&self, _lock: &TableWriteLock, _org: &str, _table: &str) -> Response {
            self.reconciles.fetch_add(1, Ordering::SeqCst);
            MetaHttpResponse::ok("shown")
        }

        async fn mark(&self, _org: &str, table: &str) -> anyhow::Result<()> {
            self.marked.lock().unwrap().push(table.to_string());
            Ok(())
        }

        fn hunt(&self, _org: &str, _table: &str, _user: &str, rows: &[Row]) {
            self.hunted.lock().unwrap().extend_from_slice(rows);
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

    fn job(table: &str, edit: Edit) -> Job {
        Job {
            org_id: "org".into(),
            user_id: "user@example.com".into(),
            table: table.into(),
            edit,
        }
    }

    fn adding(values: &[&str]) -> Job {
        job("ioc_list", Edit::Add(add(values), "now".into()))
    }

    fn removing(indicator: &str) -> Job {
        job(
            "ioc_list",
            Edit::Remove(remove(indicator, IndicatorType::Ip)),
        )
    }

    fn list() -> Arc<Memory> {
        Arc::new(Memory::with(
            "ioc_list",
            &["indicator", "type", "note"],
            json!([
                {"indicator": "1.2.3.4", "type": "ip", "note": "keep me", "_timestamp": 1},
                {"indicator": "5.6.7.8", "type": "ip", "note": "drop me", "_timestamp": 1},
            ]),
        ))
    }

    fn indicators(rows: &[Row]) -> Vec<&str> {
        rows.iter()
            .map(|r| r["indicator"].as_str().unwrap())
            .collect()
    }

    async fn message(res: Response) -> String {
        let body: Value =
            serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap();
        body["message"].as_str().unwrap_or_default().to_string()
    }

    async fn body(res: Response) -> Value {
        serde_json::from_slice(&to_bytes(res.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn test_add_appends_new_rows_and_keeps_the_stored_ones() {
        super::super::tests::meta_store().await;
        let store = list();
        let res = write_list(store.clone(), adding(&["9.9.9.9", "1.2.3.4"])).await;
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
        assert_eq!(
            *store.marked.lock().unwrap(),
            ["ioc_list"],
            "a Security list now"
        );
        let hunted = store.hunted.lock().unwrap().clone();
        assert_eq!(
            indicators(&hunted),
            ["9.9.9.9"],
            "only the new indicator is hunted"
        );
    }

    #[tokio::test]
    async fn test_an_add_of_only_held_indicators_still_shows_hidden_rows() {
        super::super::tests::meta_store().await;
        let store = list();
        let res = write_list(store.clone(), adding(&["1.2.3.4"])).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(
            store.writes.lock().unwrap().is_empty(),
            "no row was written"
        );
        assert_eq!(store.reconciles.load(Ordering::SeqCst), 1);
        assert!(
            store.hunted.lock().unwrap().is_empty(),
            "a duplicate-only add starts no retro-hunt"
        );
    }

    #[tokio::test]
    async fn test_remove_rewrites_without_the_indicator_and_keeps_every_column() {
        super::super::tests::meta_store().await;
        let store = list();
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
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
    async fn test_removing_every_indicator_empties_the_stored_list() {
        super::super::tests::meta_store().await;
        let store = list();
        let edit = RemoveIndicatorsRequest {
            indicators: ["1.2.3.4", "5.6.7.8"]
                .map(|ip| ParsedIndicator {
                    indicator: ip.to_string(),
                    kind: IndicatorType::Ip,
                })
                .to_vec(),
        };
        let res = write_list(store.clone(), job("ioc_list", Edit::Remove(edit))).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(body(res).await["removed"], 2);
        assert_eq!(*store.writes.lock().unwrap(), vec![false]);
        let rows = store.rows("ioc_list");
        assert_eq!(indicators(&rows), [""]);
        assert_eq!(
            rows[0].keys().collect::<Vec<_>>(),
            ["indicator", "type", "note"]
        );
    }

    #[tokio::test]
    async fn test_concurrent_add_and_remove_keep_both_effects() {
        super::super::tests::meta_store().await;
        let store = list();
        let (added, removed) = tokio::join!(
            write_list(store.clone(), adding(&["9.9.9.9"])),
            write_list(store.clone(), removing("5.6.7.8")),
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
        super::super::tests::meta_store().await;
        let feed = Arc::new(Memory {
            feeds: vec!["ioc_list".into()],
            ..Arc::into_inner(list()).unwrap()
        });
        let res = write_list(feed.clone(), adding(&["9.9.9.9"])).await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
        assert!(feed.writes.lock().unwrap().is_empty());

        let store = list();
        let edit = Edit::Remove(remove("5.6.7.8", IndicatorType::Ip));
        let res = write_list(store.clone(), job("ioc_other", edit)).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(store.writes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_add_creates_a_missing_list_with_the_intel_columns() {
        super::super::tests::meta_store().await;
        let store = Arc::new(Memory::default());
        let edit = Edit::Add(add(&["9.9.9.9"]), "now".into());
        let res = write_list(store.clone(), job("ioc_new", edit)).await;
        assert_eq!(res.status(), StatusCode::OK);
        let rows = store.rows("ioc_new");
        assert_eq!(rows[0].keys().collect::<Vec<_>>(), LIST_COLUMNS);
        assert_eq!(rows[0]["added_at"], "now");
    }

    #[tokio::test]
    async fn test_an_unconfirmed_read_changes_nothing() {
        super::super::tests::meta_store().await;
        let store = list();
        store.unreadable.store(true, Ordering::SeqCst);
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(message(res).await.contains("nothing was changed"));
        assert!(store.writes.lock().unwrap().is_empty());
        assert_eq!(store.rows("ioc_list").len(), 2);
    }

    #[tokio::test]
    async fn test_an_existing_list_needs_its_edit_right_even_with_the_create_right() {
        super::super::tests::meta_store().await;
        let store = list();
        store.no_edit_right.store(true, Ordering::SeqCst);
        let res = write_list(store.clone(), adding(&["9.9.9.9"])).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(store.writes.lock().unwrap().is_empty());
        let edit = Edit::Add(add(&["9.9.9.9"]), "now".into());
        let res = write_list(store.clone(), job("ioc_new", edit)).await;
        assert_eq!(res.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn test_a_failed_rewrite_puts_the_original_rows_back() {
        super::super::tests::meta_store().await;
        let store = list();
        let before = store.rows("ioc_list");
        store.failing.store(1, Ordering::SeqCst);
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(message(res).await.contains("restored unchanged"));
        assert_eq!(*store.writes.lock().unwrap(), vec![false, false]);
        let after = store.rows("ioc_list");
        assert_eq!(indicators(&after), indicators(&before));
        assert_eq!(after[1]["note"], "drop me");
        assert!(!after[0].contains_key("_timestamp"));
        assert!(
            store.marked.lock().unwrap().is_empty(),
            "a failed write marks nothing"
        );
    }

    #[tokio::test]
    async fn test_a_failed_restore_says_the_list_needs_re_importing() {
        super::super::tests::meta_store().await;
        let store = list();
        store.failing.store(2, Ordering::SeqCst);
        let res = write_list(store, removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(message(res).await.contains("restoring it also failed"));
    }

    #[tokio::test]
    async fn test_a_short_rewrite_is_caught_and_restored() {
        super::super::tests::meta_store().await;
        let store = list();
        store.lossy.store(1, Ordering::SeqCst);
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let msg = message(res).await;
        assert!(msg.contains("differ from the rows written"), "{msg}");
        assert!(msg.contains("restored unchanged"), "{msg}");
        assert_eq!(indicators(&store.rows("ioc_list")), ["1.2.3.4", "5.6.7.8"]);
    }

    #[tokio::test]
    async fn test_an_add_stored_differently_is_an_error_and_never_rewrites_the_list() {
        super::super::tests::meta_store().await;
        for (masking, lossy) in [(true, 0), (false, 1)] {
            let store = list();
            store.masking.store(masking, Ordering::SeqCst);
            store.lossy.store(lossy, Ordering::SeqCst);
            let res = write_list(store.clone(), adding(&["9.9.9.9", "8.8.8.8"])).await;
            assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR, "{masking}");
            assert!(message(res).await.contains("not rewritten"));
            assert_eq!(*store.writes.lock().unwrap(), vec![true]);
            assert_eq!(
                &indicators(&store.rows("ioc_list"))[..2],
                ["1.2.3.4", "5.6.7.8"]
            );
        }
    }

    #[tokio::test]
    async fn test_a_failed_append_that_cannot_be_checked_leaves_the_list_alone() {
        super::super::tests::meta_store().await;
        let store = list();
        store.failing.store(1, Ordering::SeqCst);
        store.unreadable_after_write.store(true, Ordering::SeqCst);
        let res = write_list(store.clone(), adding(&["9.9.9.9"])).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(*store.writes.lock().unwrap(), vec![true]);
        assert_eq!(indicators(&store.rows("ioc_list")), ["1.2.3.4", "5.6.7.8"]);
    }

    #[tokio::test]
    async fn test_a_failed_append_that_changed_nothing_is_not_rewritten() {
        super::super::tests::meta_store().await;
        let store = list();
        store.failing.store(1, Ordering::SeqCst);
        let res = write_list(store.clone(), adding(&["9.9.9.9"])).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(*store.writes.lock().unwrap(), vec![true]);
        assert_eq!(indicators(&store.rows("ioc_list")), ["1.2.3.4", "5.6.7.8"]);
    }

    #[tokio::test]
    async fn test_a_lost_lock_stops_the_write_before_it_starts() {
        super::super::tests::meta_store().await;
        let store = list();
        store.lock_lost.store(true, Ordering::SeqCst);
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(store.writes.lock().unwrap().is_empty());
        assert_eq!(store.rows("ioc_list").len(), 2);
    }

    #[tokio::test]
    async fn test_a_failed_rewrite_is_not_restored_over_the_writer_that_took_the_lock() {
        super::super::tests::meta_store().await;
        let store = list();
        store.failing.store(1, Ordering::SeqCst);
        store.lost_after_write.store(true, Ordering::SeqCst);
        let res = write_list(store.clone(), removing("5.6.7.8")).await;
        assert_eq!(res.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert!(message(res).await.contains("another writer took the list"));
        assert_eq!(*store.writes.lock().unwrap(), vec![false]);
    }

    #[tokio::test]
    async fn test_a_dropped_request_still_finishes_its_rewrite() {
        super::super::tests::meta_store().await;
        let store = list();
        store.write_delay_ms.store(200, Ordering::SeqCst);
        let request = write_list(store.clone(), removing("5.6.7.8"));
        assert!(
            tokio::time::timeout(Duration::from_millis(60), request)
                .await
                .is_err()
        );
        // Other tests write the same list, so the detached job may wait its turn on the lock.
        for _ in 0..100 {
            if indicators(&store.rows("ioc_list")) == ["1.2.3.4"] {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(indicators(&store.rows("ioc_list")), ["1.2.3.4"]);
    }

    #[tokio::test]
    async fn test_invalid_and_unknown_indicators_write_nothing() {
        super::super::tests::meta_store().await;
        let store = list();
        let res = write_list(store.clone(), adding(&["nope"])).await;
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let res = write_list(store.clone(), removing("9.9.9.9")).await;
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let res = write_list(store.clone(), adding(&["1.2.3.4"])).await;
        assert_eq!(body(res).await["added"], 0);
        assert!(store.writes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn test_writes_need_the_security_grant_and_an_intel_list() {
        let user = format!("{}@example.com", config::ider::ksuid());
        super::super::tests::grant(&user, &["GET"]);
        let res = authorize("org", &user, "ioc_list", ListChange::Edit)
            .await
            .unwrap_err();
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert!(
            message(res)
                .await
                .starts_with("Editing a threat-intel list")
        );
        let res = authorize("org", &user, "ioc_list", ListChange::RemoveIndicators)
            .await
            .unwrap_err();
        assert!(message(res).await.starts_with("Removing indicators"));
        super::super::tests::grant(&user, &["GET", "POST"]);
        assert!(
            authorize("org", &user, "ioc_list", ListChange::RemoveIndicators)
                .await
                .is_ok()
        );
        let res = authorize("org", &user, "geoip", ListChange::Edit)
            .await
            .unwrap_err();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
    }
}
