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

//! The I/O around [`config::meta::alerts::suppression`]: the batched pass-1 load, the pass-2
//! search, and the save, run and dry-run entry points.

use config::meta::{
    alerts::{
        alert::Alert,
        suppression::{
            self as rule, EvalContext, PassOne, QueryRecord, RefAlert, RefFolder, RefState,
            Reference, RowCount, Snapshot, Suppression, SuppressionError, SuppressionRecord,
            SuppressionRule,
        },
    },
    folder::FolderType,
    search::{Request, SearchEventContext, SearchEventType},
};

use crate::search::{grpc_search::grpc_search, input::SearchInput};

/// Whether the caller may see a folder member, by `(alert_id, folder_id, name)`; the dry run
/// names only the members it allows.
pub type MemberVisible<'a> = dyn Fn(&str, &str, &str) -> bool + Send + Sync + 'a;

/// Where the pass-2 search runs: the scheduler is not a querier, the dry-run handler is.
#[derive(Clone, Copy, Debug)]
pub enum SearchPath<'a> {
    Background,
    LocalAs(&'a str),
}

/// Save-time check of the alert's rule: shape, caps, references and query streams.
pub async fn validate(alert: &Alert) -> Result<(), SuppressionError> {
    let Some(stored) = alert.suppression.as_ref() else {
        return Ok(());
    };
    let rule = stored.parsed()?;
    if alert.is_real_time {
        return Err(SuppressionError::RealtimeAlert);
    }
    let refs = rule::check_shape(rule)?;
    if !rule.conditions.items.is_empty() {
        let snapshot = load_snapshot(&alert.org_id, &refs, None).await?;
        let alert_id = alert.id.map(|id| id.to_string());
        let ctx = EvalContext {
            alert_id: alert_id.as_deref(),
            snapshot: &snapshot,
            name_members: false,
        };
        rule::pass_one(&rule.conditions, &ctx)?;
    }
    if let Some(sql) = rule.sql() {
        let sql = rule::run_sql(sql)?;
        check_streams(alert, &sql).await?;
        // Planned as it will run, so a query the engine refuses never saves to fail every run.
        super::alert::plan_sql(&alert.org_id, alert.stream_type, &sql)
            .await
            .map_err(|e| SuppressionError::InvalidQuery(format!("the query cannot run: {e}")))?;
    }
    Ok(())
}

/// A non-blocking note for the editor about a rule that saves but may not do what was meant.
pub fn save_warnings(alert: &Alert) -> Vec<String> {
    let sql = alert
        .suppression
        .as_ref()
        .and_then(|s| s.parsed().ok())
        .and_then(Suppression::sql);
    match sql {
        Some(sql) if config::utils::sql::is_bare_aggregate_query(sql) => vec![
            "The suppression query aggregates without GROUP BY or HAVING, so it always returns one row and always suppresses. Add a HAVING clause, for example HAVING count(*) > 0.".to_string(),
        ],
        _ => Vec::new(),
    }
}

/// Scheduler entry: pass 1, then the query only when pass 1 leaves the verdict open.
pub async fn check(
    trace_id: &str,
    alert: &Alert,
    stored: &SuppressionRule,
    window: (i64, i64),
) -> Result<SuppressionRecord, SuppressionError> {
    let rule = stored.parsed()?;
    let pass_one = if rule.conditions.items.is_empty() {
        PassOne {
            value: None,
            conditions: Vec::new(),
        }
    } else {
        let refs = rule::check_shape(rule)?;
        let snapshot = load_snapshot(&alert.org_id, &refs, None).await?;
        let alert_id = alert.id.map(|id| id.to_string());
        let ctx = EvalContext {
            alert_id: alert_id.as_deref(),
            snapshot: &snapshot,
            name_members: false,
        };
        rule::pass_one(&rule.conditions, &ctx)?
    };
    let query = match (
        rule.sql(),
        rule::decided_without_query(rule.combine(), pass_one.value),
    ) {
        (Some(sql), None) => {
            let sql = rule::run_sql(sql)?;
            let rows = run_query(trace_id, alert, &sql, window, SearchPath::Background).await?;
            QueryRecord::rows(rows)
        }
        _ => QueryRecord::default(),
    };
    Ok(rule::record(rule, pass_one, query, None))
}

/// Dry-run entry: every condition and the query run, and each failure is reported in place.
/// Folder members `visible` refuses are counted but not named.
pub async fn dry_run(
    trace_id: &str,
    user_id: &str,
    alert: &Alert,
    rule: &Suppression,
    window: (i64, i64),
    visible: Option<&MemberVisible<'_>>,
) -> Result<SuppressionRecord, SuppressionError> {
    let refs = rule::check_shape(rule)?;
    let snapshot = load_snapshot(&alert.org_id, &refs, visible).await?;
    let alert_id = alert.id.map(|id| id.to_string());
    let ctx = EvalContext {
        alert_id: alert_id.as_deref(),
        snapshot: &snapshot,
        name_members: true,
    };
    let (pass_one, mut error) = rule::pass_one_each(&rule.conditions, &ctx);
    let query = match rule.sql() {
        None => QueryRecord::default(),
        Some(sql) => {
            let rows = match rule::run_sql(sql) {
                Ok(sql) => match check_streams(alert, &sql).await {
                    Ok(()) => {
                        run_query(trace_id, alert, &sql, window, SearchPath::LocalAs(user_id)).await
                    }
                    Err(e) => Err(e),
                },
                Err(e) => Err(e),
            };
            match rows {
                Ok(rows) => QueryRecord::rows(rows),
                Err(e) => {
                    let failed = QueryRecord::failed(&e);
                    error = error.or_else(|| failed.error.clone());
                    failed
                }
            }
        }
    };
    Ok(rule::record(rule, pass_one, query, error))
}

/// The streams the rule's query reads, under the type the search resolves unprefixed tables to:
/// the alert's own `stream_type` on save, the request's on a dry run.
#[cfg(any(feature = "enterprise", test))]
pub fn query_sources(
    org_id: &str,
    rule: &Suppression,
    stream_type: config::meta::stream::StreamType,
) -> Vec<crate::authz::QuerySource> {
    rule.sql()
        .map(|sql| crate::authz::QuerySource::Sql {
            org_id: org_id.to_string(),
            sql: sql.to_string(),
            default_type: stream_type,
        })
        .into_iter()
        .collect()
}

/// Keeps an error the send already recorded; the suppression error is appended, never replaced.
pub fn with_suppression_error(existing: Option<String>, e: &SuppressionError) -> Option<String> {
    let note = format!("suppression: {e}");
    Some(match existing {
        Some(prior) if !prior.is_empty() => format!("{prior}; {note}"),
        _ => note,
    })
}

/// One batched read per reference kind; fails only on a database error.
async fn load_snapshot(
    org_id: &str,
    refs: &[Reference],
    visible: Option<&MemberVisible<'_>>,
) -> Result<Snapshot, SuppressionError> {
    let internal = |e: infra::errors::Error| SuppressionError::Internal(e.to_string());
    let mut alert_ids: Vec<&str> = Vec::new();
    let mut folder_ids: Vec<&str> = Vec::new();
    for reference in refs {
        match reference {
            Reference::Alert(id) => alert_ids.push(id),
            Reference::Folder(id) => folder_ids.push(id),
        }
    }
    alert_ids.sort_unstable();
    alert_ids.dedup();
    folder_ids.sort_unstable();
    folder_ids.dedup();

    let conn = infra::db::get_orm_client_ro().await;
    let mut snapshot = Snapshot::default();
    let mut rows = infra::table::alerts::link_rows_by_ids(conn, org_id, &alert_ids)
        .await
        .map_err(internal)?;
    if !folder_ids.is_empty() {
        let folders = infra::table::folders::list_folders(org_id, FolderType::Alerts)
            .await
            .map_err(internal)?;
        for folder in folders
            .into_iter()
            .filter(|f| folder_ids.contains(&f.folder_id.as_str()))
        {
            let entry = RefFolder {
                name: folder.name,
                alert_ids: Vec::new(),
            };
            snapshot.folders.insert(folder.folder_id, entry);
        }
        let members = infra::table::alerts::link_rows_in_folders(conn, org_id, &folder_ids)
            .await
            .map_err(internal)?;
        for (folder_id, row) in members {
            if visible.is_some_and(|visible| !visible(&row.id, &folder_id, &row.name)) {
                snapshot.hidden.insert(row.id.clone());
            }
            if let Some(folder) = snapshot.folders.get_mut(&folder_id) {
                folder.alert_ids.push(row.id.clone());
            }
            rows.push(row);
        }
    }
    // Composites live in their own table: name them, rather than call them missing.
    let missing: Vec<&str> = alert_ids
        .iter()
        .copied()
        .filter(|id| !rows.iter().any(|row| row.id == *id))
        .collect();
    for composite in infra::table::alert_composites::list_by_ids(conn, org_id, &missing)
        .await
        .map_err(|e| SuppressionError::Internal(e.to_string()))?
    {
        snapshot.composites.insert(composite.id);
    }
    for row in rows {
        let alert = RefAlert {
            name: row.name,
            enabled: row.enabled,
            is_real_time: row.is_real_time,
        };
        snapshot.alerts.insert(row.id, alert);
    }
    let ids: Vec<String> = snapshot.alerts.keys().cloned().collect();
    // One read for the outcome and the own-rule hold together (decision 21).
    for state in infra::table::alert_states::suppression_ref_states_with(conn, &ids)
        .await
        .map_err(internal)?
    {
        let at = RefState {
            last_outcome: state.last_outcome,
            last_outcome_at: state.last_outcome_at,
            held_by_rule: state.held_by_rule,
        };
        snapshot.states.insert(state.alert_id, at);
    }
    Ok(snapshot)
}

async fn check_streams(alert: &Alert, sql: &str) -> Result<(), SuppressionError> {
    if config::meta::self_reporting::protected_streams::sql_reads_digest(sql) {
        return Err(SuppressionError::InvalidQuery(format!(
            "the query reads the protected stream {}",
            config::meta::alerts::alert_calibration::DIGEST_STREAM
        )));
    }
    super::check_query_streams(
        &alert.org_id,
        alert.stream_type,
        sql,
        alert.trigger_condition.period,
    )
    .await
    .map_err(|e| SuppressionError::InvalidQuery(e.to_string()))
}

async fn run_query(
    trace_id: &str,
    alert: &Alert,
    sql: &str,
    (start, end): (i64, i64),
    path: SearchPath<'_>,
) -> Result<RowCount, SuppressionError> {
    let context = SearchEventContext::with_alert(Some(format!(
        "/alerts/{}/{}/{}/suppression",
        alert.org_id, alert.stream_type, alert.stream_name
    )));
    // `sql` is already the run text of [`rule::run_sql`].
    let req = Request::new(sql.to_string(), start, end)
        .with_size(rule::QUERY_ROW_LIMIT as i64)
        .with_search_type(SearchEventType::Alerts)
        .with_search_event_context(Some(context));
    let input = SearchInput::internal(trace_id, &alert.org_id, alert.stream_type, req);
    let query_error = |e: infra::errors::Error| SuppressionError::Query(e.to_string());
    let resp = match path {
        SearchPath::Background => grpc_search(input)
            .await
            .and_then(|out| out.into_response())
            .map_err(query_error)?,
        SearchPath::LocalAs(user_id) => crate::search::search(input.with_user_id(Some(user_id)))
            .await
            .map_err(query_error)?,
    };
    let resp =
        super::complete_response(resp).map_err(|e| SuppressionError::Query(e.to_string()))?;
    Ok(RowCount::from_len(resp.hits.len()))
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::suppression::{SuppressionQuery, SuppressionRule};

    use super::*;

    #[test]
    fn a_send_error_is_kept_and_the_suppression_error_appended() {
        let e = SuppressionError::SelfReference;
        let cases = [
            (
                None,
                "suppression: SelfReference: an alert cannot be suppressed by its own state",
            ),
            (
                Some(""),
                "suppression: SelfReference: an alert cannot be suppressed by its own state",
            ),
            (
                Some("webhook down"),
                "webhook down; suppression: SelfReference: an alert cannot be suppressed by its own state",
            ),
        ];
        for (existing, want) in cases {
            let got = with_suppression_error(existing.map(str::to_string), &e);
            assert_eq!(got.as_deref(), Some(want));
        }
    }

    #[test]
    fn a_bare_aggregate_query_warns_at_save() {
        let with_sql = |sql: &str| {
            let mut alert = Alert::default();
            alert.suppression = Some(SuppressionRule::Parsed(Suppression {
                conditions: Default::default(),
                query: Some(SuppressionQuery { sql: sql.into() }),
                combine: None,
            }));
            alert
        };
        assert_eq!(save_warnings(&with_sql("SELECT count(*) FROM t")).len(), 1);
        let grouped = "SELECT count(*) FROM t HAVING count(*) > 0";
        assert!(save_warnings(&with_sql(grouped)).is_empty());
        assert!(save_warnings(&Alert::default()).is_empty());
    }

    #[tokio::test]
    async fn an_unreadable_or_realtime_rule_is_rejected_before_any_read() {
        let unknown: SuppressionRule =
            config::utils::json::from_str(r#"{"conditions":{"items":[{"fn":"later","args":{}}]}}"#)
                .unwrap();
        let mut alert = Alert::default();
        alert.suppression = Some(unknown.clone());
        assert_eq!(
            validate(&alert).await.unwrap_err().code(),
            "UnknownFunction"
        );
        assert_eq!(
            check("t", &alert, &unknown, (0, 1))
                .await
                .unwrap_err()
                .code(),
            "UnknownFunction"
        );
        let mut realtime = Alert::default();
        realtime.is_real_time = true;
        realtime.suppression = Some(SuppressionRule::Parsed(Suppression {
            conditions: Default::default(),
            query: Some(SuppressionQuery {
                sql: "SELECT 1".into(),
            }),
            combine: None,
        }));
        assert_eq!(
            validate(&realtime).await.unwrap_err(),
            SuppressionError::RealtimeAlert
        );
        assert!(validate(&Alert::default()).await.is_ok());
    }
    #[tokio::test]
    async fn the_query_streams_are_authorized_under_the_type_the_search_reads() {
        use config::meta::stream::StreamType;

        use crate::authz::{FakeStreamChecker, TypedStream, authorize_with};

        let rule = Suppression {
            conditions: Default::default(),
            query: Some(SuppressionQuery {
                sql: "SELECT * FROM \"cpu\"".into(),
            }),
            combine: None,
        };
        // The user can read logs/cpu only: a type the search reads must not borrow that grant.
        let checker = FakeStreamChecker::default();
        let grant = |stream_type| TypedStream {
            org_id: "o1".into(),
            stream_type,
            name: "cpu".into(),
        };
        checker.grant_read("u1", &grant(StreamType::Logs));
        for stream_type in [
            StreamType::Metrics,
            StreamType::Traces,
            StreamType::Profiles,
            StreamType::ServiceGraph,
            StreamType::Metadata,
        ] {
            let sources = query_sources("o1", &rule, stream_type);
            assert!(
                authorize_with(&checker, "u1", &sources).await.is_err(),
                "{stream_type}: an unreadable stream passed"
            );
        }
        assert!(
            authorize_with(
                &checker,
                "u1",
                &query_sources("o1", &rule, StreamType::Logs)
            )
            .await
            .is_ok()
        );
        // A metrics alert whose stream the user can read saves.
        checker.grant_read("u1", &grant(StreamType::Metrics));
        let metrics = query_sources("o1", &rule, StreamType::Metrics);
        assert!(authorize_with(&checker, "u1", &metrics).await.is_ok());
        let no_query = Suppression {
            query: None,
            ..rule
        };
        assert!(query_sources("o1", &no_query, StreamType::Logs).is_empty());
    }

    #[tokio::test]
    async fn a_type_prefix_and_every_joined_stream_are_authorized() {
        use config::meta::stream::StreamType;

        use crate::authz::{FakeStreamChecker, TypedStream, authorize_with};

        let with_sql = |sql: &str| Suppression {
            conditions: Default::default(),
            query: Some(SuppressionQuery { sql: sql.into() }),
            combine: None,
        };
        let stream = |stream_type, name: &str| TypedStream {
            org_id: "o1".into(),
            stream_type,
            name: name.into(),
        };
        let checker = FakeStreamChecker::default();
        checker.grant_read("u1", &stream(StreamType::Logs, "cpu"));
        // A type prefix names its own type, whatever type unprefixed tables default to.
        let prefixed = with_sql("SELECT * FROM \"metrics\".\"cpu\"");
        let sources = query_sources("o1", &prefixed, StreamType::Logs);
        assert!(authorize_with(&checker, "u1", &sources).await.is_err());
        checker.grant_read("u1", &stream(StreamType::Metrics, "cpu"));
        assert!(authorize_with(&checker, "u1", &sources).await.is_ok());
        // A join needs every stream it reads.
        let joined = with_sql("SELECT * FROM \"cpu\" JOIN \"mem\" ON cpu.host = mem.host");
        let sources = query_sources("o1", &joined, StreamType::Logs);
        assert!(authorize_with(&checker, "u1", &sources).await.is_err());
        checker.grant_read("u1", &stream(StreamType::Logs, "mem"));
        assert!(authorize_with(&checker, "u1", &sources).await.is_ok());
    }
}
