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

//! AutoResolve on alerts: `autoresolve_triggers` links a saved AutoResolve to each alert it starts
//! from, and a run and a correction record the alert, and the incident analysis, they came from.

use sea_orm::ConnectionTrait;
use sea_orm_migration::prelude::*;

use super::{
    m20261225_000001_create_autoresolve_tables::RUNS_LIVE_IDX,
    m20261228_000001_add_autoresolve_run_incident::RUNS_INCIDENT_LIVE_IDX,
};

const TRIGGERS_LINK_IDX: &str = "autoresolve_triggers_org_autoresolve_kind_alert_idx";
const TRIGGERS_ALERT_IDX: &str = "autoresolve_triggers_org_region_kind_alert_idx";
const RUNS_ALERT_IDX: &str = "autoresolve_runs_org_alert_created_idx";
const RUNS_LAST_IDX: &str = "autoresolve_runs_org_autoresolve_alert_created_idx";
const RUNS_ANALYSIS_IDX: &str = "autoresolve_runs_org_analysis_run_idx";
const RUN_INDEXES: [&str; 3] = [RUNS_ALERT_IDX, RUNS_LAST_IDX, RUNS_ANALYSIS_IDX];
const RUNS: &str = "autoresolve_runs";
const CORRECTIONS: &str = "autoresolve_corrections";
const ANALYSIS_RUN_ID: &str = "analysis_run_id";
const ALERT_ID: &str = "alert_id";
const PERSON: &str = "person";
/// The run states that held an AutoResolve and an incident before a run could wait for an analysis.
const LIVE_BEFORE: [&str; 4] = [
    "investigating",
    "waiting_approval",
    "proceeding",
    "checking",
];
const WAITING_ANALYSIS: &str = "waiting_analysis";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let conn = manager.get_connection();
        let backend = conn.get_database_backend();
        conn.execute(backend.build(&triggers_table())).await?;
        for index in link_indexes() {
            conn.execute(backend.build(&index)).await?;
        }
        conn.execute(backend.build(&copy_links()?)).await?;
        add_column(manager, RUNS, ANALYSIS_RUN_ID).await?;
        add_column(manager, RUNS, ALERT_ID).await?;
        add_column(manager, CORRECTIONS, ALERT_ID).await?;
        for index in run_indexes() {
            conn.execute(backend.build(&index)).await?;
        }
        let mut live = LIVE_BEFORE.to_vec();
        live.push(WAITING_ANALYSIS);
        rebuild_live_indexes(manager, &live, true).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // Fails while two alerts each hold a live run of one AutoResolve: the index before this
        // migration cannot hold both, so they must end first.
        rebuild_live_indexes(manager, &LIVE_BEFORE, false).await?;
        for name in RUN_INDEXES {
            let index = Index::drop()
                .if_exists()
                .name(name)
                .table(AutoresolveRuns::Table)
                .to_owned();
            manager.drop_index(index).await?;
        }
        drop_column(manager, CORRECTIONS, ALERT_ID).await?;
        drop_column(manager, RUNS, ALERT_ID).await?;
        drop_column(manager, RUNS, ANALYSIS_RUN_ID).await?;
        manager
            .drop_table(
                Table::drop()
                    .table(AutoresolveTriggers::Table)
                    .if_exists()
                    .to_owned(),
            )
            .await
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveTriggers {
    Table,
    Id,
    Org,
    Region,
    AutoresolveId,
    Kind,
    AlertId,
    Enabled,
    ApprovedBy,
    ApprovedAtUs,
    PausedBy,
    PausedAtUs,
    CreatedBy,
    CreatedAtUs,
    UpdatedAtUs,
}

#[derive(DeriveIden, Clone, Copy)]
enum Autoresolve {
    Table,
    Id,
    Org,
    Region,
    TriggerKind,
    TriggerAlertId,
    TriggerEnabled,
    TriggerApprovedBy,
    TriggerApprovedAtUs,
    CreatedBy,
    CreatedAtUs,
    UpdatedAtUs,
}

#[derive(DeriveIden, Clone, Copy)]
enum AutoresolveRuns {
    Table,
    Org,
    AutoresolveId,
    IncidentId,
    State,
    AlertId,
    AnalysisRunId,
    CreatedAtUs,
}

fn triggers_table() -> TableCreateStatement {
    use AutoresolveTriggers as T;
    let varchar = |col: T, len: u32| ColumnDef::new(col).string_len(len).not_null().to_owned();
    let bigint = |col: T| ColumnDef::new(col).big_integer().not_null().to_owned();
    Table::create()
        .table(T::Table)
        .if_not_exists()
        .col(varchar(T::Id, 27).primary_key().to_owned())
        .col(varchar(T::Org, 256))
        .col(varchar(T::Region, 128))
        .col(varchar(T::AutoresolveId, 27))
        .col(varchar(T::Kind, 16))
        .col(varchar(T::AlertId, 256))
        .col(ColumnDef::new(T::Enabled).boolean().not_null())
        .col(ColumnDef::new(T::ApprovedBy).string_len(256).null())
        .col(ColumnDef::new(T::ApprovedAtUs).big_integer().null())
        .col(ColumnDef::new(T::PausedBy).string_len(256).null())
        .col(ColumnDef::new(T::PausedAtUs).big_integer().null())
        .col(varchar(T::CreatedBy, 256))
        .col(bigint(T::CreatedAtUs))
        .col(bigint(T::UpdatedAtUs))
        .to_owned()
}

fn link_indexes() -> [IndexCreateStatement; 2] {
    use AutoresolveTriggers as T;
    [
        Index::create()
            .if_not_exists()
            .name(TRIGGERS_LINK_IDX)
            .table(T::Table)
            .col(T::Org)
            .col(T::AutoresolveId)
            .col(T::Kind)
            .col(T::AlertId)
            .unique()
            .to_owned(),
        Index::create()
            .if_not_exists()
            .name(TRIGGERS_ALERT_IDX)
            .table(T::Table)
            .col(T::Org)
            .col(T::Region)
            .col(T::Kind)
            .col(T::AlertId)
            .to_owned(),
    ]
}

/// A row had one trigger, so its link takes the row's own id; a retry skips the links it made.
/// A trigger that was off keeps no approver, so switching its link on is a new approval.
fn copy_links() -> Result<InsertStatement, DbErr> {
    use Autoresolve as A;
    use AutoresolveTriggers as T;
    let was_on = || Expr::col((A::Table, A::TriggerEnabled)).eq(true);
    let if_on = |column: A| Expr::case(was_on(), Expr::col((A::Table, column)));
    let copied = Query::select()
        .expr(Expr::val(1))
        .from(T::Table)
        .and_where(Expr::col((T::Table, T::Id)).equals((A::Table, A::Id)))
        .to_owned();
    let linked = Query::select()
        .column((A::Table, A::Id))
        .column((A::Table, A::Org))
        .column((A::Table, A::Region))
        .column((A::Table, A::Id))
        .column((A::Table, A::TriggerKind))
        .column((A::Table, A::TriggerAlertId))
        .column((A::Table, A::TriggerEnabled))
        .expr(if_on(A::TriggerApprovedBy))
        .expr(if_on(A::TriggerApprovedAtUs))
        .column((A::Table, A::CreatedBy))
        .column((A::Table, A::CreatedAtUs))
        .column((A::Table, A::UpdatedAtUs))
        .from(A::Table)
        .and_where(Expr::col((A::Table, A::TriggerKind)).ne(PERSON))
        .and_where(Expr::col((A::Table, A::TriggerAlertId)).is_not_null())
        .and_where(Expr::exists(copied).not())
        .to_owned();
    let mut insert = Query::insert();
    insert
        .into_table(T::Table)
        .columns([
            T::Id,
            T::Org,
            T::Region,
            T::AutoresolveId,
            T::Kind,
            T::AlertId,
            T::Enabled,
            T::ApprovedBy,
            T::ApprovedAtUs,
            T::CreatedBy,
            T::CreatedAtUs,
            T::UpdatedAtUs,
        ])
        .select_from(linked)
        .map_err(|e| DbErr::Custom(e.to_string()))?;
    Ok(insert)
}

/// The runs one alert started, newest first; the newest run of each AutoResolve and alert; and
/// the run that waits for one incident analysis.
fn run_indexes() -> [IndexCreateStatement; 3] {
    use AutoresolveRuns as R;
    let on_runs = |name: &str| {
        Index::create()
            .if_not_exists()
            .name(name)
            .table(R::Table)
            .col(R::Org)
            .to_owned()
    };
    [
        on_runs(RUNS_ALERT_IDX)
            .col(R::AlertId)
            .col(R::CreatedAtUs)
            .to_owned(),
        on_runs(RUNS_LAST_IDX)
            .col(R::AutoresolveId)
            .col(R::AlertId)
            .col(R::CreatedAtUs)
            .to_owned(),
        // Few runs ever wait for an analysis, so the index holds only those that name one.
        on_runs(RUNS_ANALYSIS_IDX)
            .col(R::AnalysisRunId)
            .and_where(Expr::col(R::AnalysisRunId).is_not_null())
            .to_owned(),
    ]
}

/// A nullable text column; SQLite has no `ADD COLUMN IF NOT EXISTS`, so a retry skips one that
/// is already there.
async fn add_column(manager: &SchemaManager<'_>, table: &str, column: &str) -> Result<(), DbErr> {
    if manager.has_column(table, column).await? {
        return Ok(());
    }
    let added = ColumnDef::new(Alias::new(column))
        .string_len(256)
        .null()
        .to_owned();
    let alter = Table::alter()
        .table(Alias::new(table))
        .add_column(added)
        .to_owned();
    manager.alter_table(alter).await
}

async fn drop_column(manager: &SchemaManager<'_>, table: &str, column: &str) -> Result<(), DbErr> {
    if !manager.has_column(table, column).await? {
        return Ok(());
    }
    let alter = Table::alter()
        .table(Alias::new(table))
        .drop_column(Alias::new(column))
        .to_owned();
    manager.alter_table(alter).await
}

/// The two "one run that has not ended" unique indexes hold `states`. A partial index cannot be
/// altered, so each is dropped and created again; a retry finds nothing to drop.
async fn rebuild_live_indexes(
    manager: &SchemaManager<'_>,
    states: &[&str],
    per_alert: bool,
) -> Result<(), DbErr> {
    use AutoresolveRuns as R;
    for name in [RUNS_LIVE_IDX, RUNS_INCIDENT_LIVE_IDX] {
        let dropped = Index::drop()
            .if_exists()
            .name(name)
            .table(R::Table)
            .to_owned();
        manager.drop_index(dropped).await?;
    }
    let one_per = |name: &str, holder: R| {
        Index::create()
            .if_not_exists()
            .name(name)
            .table(R::Table)
            .col(R::Org)
            .col(holder)
            .unique()
            .and_where(Expr::col(holder).is_not_null())
            .and_where(Expr::col(R::State).is_in(states.iter().copied()))
            .to_owned()
    };
    manager
        .create_index(one_per(RUNS_INCIDENT_LIVE_IDX, R::IncidentId))
        .await?;
    if !per_alert {
        return manager
            .create_index(one_per(RUNS_LIVE_IDX, R::AutoresolveId))
            .await;
    }
    let conn = manager.get_connection();
    conn.execute_unprepared(&live_per_alert_sql(states)).await?;
    Ok(())
}

/// One run that has not ended per AutoResolve and alert; the runs no alert started share one
/// place. An expression index, which the query builder cannot write, so it is plain SQL.
fn live_per_alert_sql(states: &[&str]) -> String {
    let states: Vec<String> = states.iter().map(|state| format!("'{state}'")).collect();
    format!(
        "CREATE UNIQUE INDEX IF NOT EXISTS {RUNS_LIVE_IDX} ON {RUNS} \
         (org, autoresolve_id, (COALESCE(alert_id, ''))) \
         WHERE autoresolve_id IS NOT NULL AND state IN ({})",
        states.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::TriggerKind;
    use sea_orm::{EntityTrait, QueryOrder};

    use super::*;
    use crate::{
        errors::{DbError, Error},
        table::{
            autoresolve::{self, NewAutoResolve},
            autoresolve_runs::{self, NewRun},
            autoresolve_test_support::{backends_before_alert_links, drop_schema},
            entity::autoresolve_triggers::{Column, Entity as Links},
        },
    };

    /// A row as the table held it before links: its trigger in its own columns.
    async fn old_row(
        conn: &impl ConnectionTrait,
        id: &str,
        kind: &str,
        on: bool,
        by: Option<&str>,
    ) {
        let flow = NewAutoResolve {
            id: id.into(),
            org: "acme".into(),
            region: "r1".into(),
            name: format!("flow {id}"),
            goal: "restart the stuck deploy".into(),
            connection_ids: r#"["c1"]"#.into(),
            connection_names: r#"{"c1":"k8s"}"#.into(),
            created_by: "ada@example.com".into(),
            from_run_id: None,
            now_us: 7,
        };
        autoresolve::insert_with(conn, flow).await.unwrap();
        let alert = (kind != PERSON).then_some("alert-1");
        let old = Query::update()
            .table(Autoresolve::Table)
            .value(Autoresolve::TriggerKind, kind)
            .value(Autoresolve::TriggerAlertId, alert)
            .value(Autoresolve::TriggerEnabled, on)
            .value(Autoresolve::TriggerApprovedBy, by)
            .value(Autoresolve::TriggerApprovedAtUs, by.map(|_| 9_i64))
            .and_where(Expr::col(Autoresolve::Id).eq(id))
            .to_owned();
        conn.execute(conn.get_database_backend().build(&old))
            .await
            .unwrap();
    }

    /// A run of AutoResolve `f1`; it waits for an analysis of incident `i1` when `waits`.
    fn run(id: &str, waits: bool) -> NewRun {
        NewRun {
            id: id.into(),
            org: "acme".into(),
            region: "default".into(),
            autoresolve_id: Some("f1".into()),
            goal: "restart the stuck pod".into(),
            connection_ids: "[]".into(),
            connection_names: "{}".into(),
            trigger_kind: TriggerKind::Alert,
            trigger_context: None,
            requester: "system".into(),
            turn_identity: "agent@acme.com".into(),
            session_id: "sess".into(),
            approval_channel: "slack".into(),
            turn_deadline_us: None,
            idempotency_key: format!("key-{id}"),
            incident_id: waits.then(|| "i1".into()),
            analysis_run_id: waits.then(|| "a1".into()),
            alert_id: None,
            now_us: 1,
        }
    }

    #[tokio::test]
    async fn each_triggered_row_becomes_one_link_with_its_switch_and_approver() {
        for (backend, db, schema) in backends_before_alert_links().await {
            let manager = SchemaManager::new(&db);
            old_row(&db, "on", "alert", true, Some("ada@example.com")).await;
            old_row(&db, "off", "incident", false, Some("bob@example.com")).await;
            old_row(&db, "paused", "alert", false, None).await;
            old_row(&db, "person", PERSON, false, None).await;

            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();

            let links = Links::find().order_by_asc(Column::Id).all(&db).await;
            let got: Vec<_> = links
                .unwrap()
                .into_iter()
                .map(|l| {
                    assert_eq!((l.alert_id.as_str(), l.region.as_str()), ("alert-1", "r1"));
                    assert_eq!(
                        (l.created_at_us, l.autoresolve_id.as_str()),
                        (7, l.id.as_str())
                    );
                    assert_eq!((&l.paused_by, l.paused_at_us), (&None, None));
                    (
                        l.id.clone(),
                        l.kind,
                        l.enabled,
                        l.approved_by,
                        l.approved_at_us,
                    )
                })
                .collect();
            let link = |id: &str, kind: &str, on: bool, by: Option<&str>| {
                let by = by.map(str::to_string);
                (
                    id.to_string(),
                    kind.to_string(),
                    on,
                    by.clone(),
                    by.map(|_| 9),
                )
            };
            assert_eq!(
                got,
                [
                    link("off", "incident", false, None),
                    link("on", "alert", true, Some("ada@example.com")),
                    link("paused", "alert", false, None),
                ],
                "{backend}"
            );
            drop_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn up_adds_the_links_columns_and_indexes_and_down_takes_them_back() {
        for (backend, db, schema) in backends_before_alert_links().await {
            let manager = SchemaManager::new(&db);
            let columns = [
                (RUNS, ANALYSIS_RUN_ID),
                (RUNS, ALERT_ID),
                (CORRECTIONS, ALERT_ID),
            ];
            let table = AutoresolveTriggers::Table.to_string();
            let shape = || async {
                let mut found = vec![manager.has_table(&table).await.unwrap()];
                for index in RUN_INDEXES {
                    found.push(manager.has_index(RUNS, index).await.unwrap());
                }
                for (table, column) in columns {
                    found.push(manager.has_column(table, column).await.unwrap());
                }
                found
            };
            let live_run = |id: &'static str, alert: Option<&'static str>| {
                let new = NewRun {
                    alert_id: alert.map(String::from),
                    ..run(id, false)
                };
                let db = &db;
                async move { autoresolve_runs::insert_with(db, new).await }
            };
            let refused = |got: Result<_, Error>| {
                matches!(got, Err(Error::DbError(DbError::UniqueViolation)))
            };

            Migration.up(&manager).await.unwrap();
            Migration.up(&manager).await.unwrap();
            assert_eq!(shape().await, [true; 7], "{backend}: after up");
            let waiting = autoresolve_runs::insert_with(&db, run("r1", true)).await;
            assert_eq!(waiting.unwrap().state, "waiting_analysis", "{backend}");
            let second = live_run("r2", None).await;
            assert!(
                refused(second),
                "{backend}: a waiting run holds its AutoResolve"
            );

            Migration.down(&manager).await.unwrap();
            Migration.down(&manager).await.unwrap();
            assert_eq!(shape().await, [false; 7], "{backend}: after down");

            Migration.up(&manager).await.unwrap();
            assert_eq!(shape().await, [true; 7], "{backend}: after up again");
            let kept = autoresolve_runs::get_with(&db, "acme", "r1").await.unwrap();
            let kept = kept.map(|run| (run.state, run.analysis_run_id));
            let want = Some(("waiting_analysis".to_string(), None));
            assert_eq!(kept, want, "{backend}: the run after down and up");
            let second = live_run("r2", None).await;
            assert!(refused(second), "{backend}: after up again");
            // Each alert holds its own place beside the runs no alert started.
            let by_alert = live_run("r3", Some("a1")).await;
            assert!(by_alert.is_ok(), "{backend}: {by_alert:?}");
            let same_alert = live_run("r4", Some("a1")).await;
            assert!(refused(same_alert), "{backend}: the same alert again");
            let other_alert = live_run("r5", Some("a2")).await;
            assert!(other_alert.is_ok(), "{backend}: {other_alert:?}");
            let down = Migration.down(&manager).await;
            assert!(down.is_err(), "{backend}: two alerts' live runs block down");
            drop_schema(schema).await;
        }
    }
}
