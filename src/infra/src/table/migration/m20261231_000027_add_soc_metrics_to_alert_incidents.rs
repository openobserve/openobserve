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

//! A security case's closing verdict, who closed it and when a person first acted on it, so SOC
//! metrics read columns; [`backfill_once`] fills existing cases from their timelines after the DDL.

use std::collections::HashMap;

use config::{
    META_ORG_ID,
    meta::alerts::incidents::{IncidentEvent, IncidentEventType, SYSTEM_USER_EMAIL},
};
use sea_orm::{ConnectionTrait, DatabaseConnection, QueryResult, TransactionTrait};
use sea_orm_migration::prelude::*;

const TABLE: &str = "alert_incidents";
const RESOLVED_INDEX: &str = "alert_incidents_org_resolved_idx";
const PAGE_SIZE: u64 = 500;
/// The `kv_store` key under `_meta` that records the backfill finished.
const BACKFILL_DONE_KEY: &str = "migration/soc_metrics_backfill";

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for (name, column) in columns() {
            // SQLite drops IF NOT EXISTS, so a retry must skip a column already added.
            if !manager.has_column(TABLE, name).await? {
                manager.alter_table(add_column(column)).await?;
            }
        }
        manager.create_index(resolved_index()).await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        let db = manager.get_connection();
        db.execute(db.get_database_backend().build(&forget_backfill()))
            .await?;
        manager
            .drop_index(
                Index::drop()
                    .if_exists()
                    .name(RESOLVED_INDEX)
                    .table(AlertIncidents::Table)
                    .to_owned(),
            )
            .await?;
        for (name, _) in columns() {
            if manager.has_column(TABLE, name).await? {
                manager
                    .alter_table(
                        Table::alter()
                            .table(AlertIncidents::Table)
                            .drop_column(Alias::new(name))
                            .to_owned(),
                    )
                    .await?;
            }
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum AlertIncidents {
    Table,
    Id,
    OrgId,
    Status,
    SecurityCase,
    AcknowledgedAt,
    ResolvedAt,
    Verdict,
    ResolvedBy,
    TriagedAt,
}

#[derive(DeriveIden)]
enum IncidentEvents {
    Table,
    OrgId,
    IncidentId,
    Events,
}

#[derive(DeriveIden)]
enum KvStore {
    Table,
    OrgId,
    Key,
    Value,
    CreatedAt,
    UpdatedAt,
}

/// What a case's timeline says about its close and its first acknowledgement.
#[derive(Debug, Default, PartialEq)]
struct Filled {
    verdict: Option<String>,
    resolved_by: Option<String>,
    triaged_at: Option<i64>,
}

impl Filled {
    fn of(resolved: bool, acknowledged_at: Option<i64>, events: &[IncidentEvent]) -> Self {
        let mut close: Option<(Option<String>, String)> = None;
        let mut triaged_at: Option<i64> = None;
        for event in events {
            if event.event_type.person_triage() {
                triaged_at = Some(triaged_at.map_or(event.timestamp, |t| t.min(event.timestamp)));
            }
            match &event.event_type {
                IncidentEventType::Resolved { user_id, .. } => {
                    let by = user_id
                        .clone()
                        .unwrap_or_else(|| SYSTEM_USER_EMAIL.to_string());
                    close = Some((None, by));
                }
                IncidentEventType::Verdict {
                    user_id, verdict, ..
                } => close = Some((Some(verdict.as_str().to_string()), user_id.clone())),
                IncidentEventType::Reopened { .. } => close = None,
                _ => {}
            }
        }
        let (verdict, resolved_by) = match close.filter(|_| resolved) {
            Some((verdict, by)) => (verdict, Some(by)),
            None => (None, None),
        };
        Self {
            verdict,
            resolved_by,
            // The stored ack can outlive its lost event, so the earlier of the two is the first.
            triaged_at: triaged_at.into_iter().chain(acknowledged_at).min(),
        }
    }

    fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

struct Case {
    id: String,
    org_id: String,
    resolved: bool,
    acknowledged_at: Option<i64>,
}

impl Case {
    fn from_row(row: &QueryResult) -> Option<Self> {
        Some(Self {
            id: row.try_get("", "id").ok()?,
            org_id: row.try_get("", "org_id").ok()?,
            resolved: row.try_get::<String>("", "status").ok()? == "resolved",
            acknowledged_at: row.try_get("", "acknowledged_at").ok()?,
        })
    }
}

fn columns() -> [(&'static str, ColumnDef); 3] {
    [
        (
            "verdict",
            ColumnDef::new(AlertIncidents::Verdict)
                .string_len(32)
                .null()
                .to_owned(),
        ),
        (
            "resolved_by",
            ColumnDef::new(AlertIncidents::ResolvedBy)
                .string_len(256)
                .null()
                .to_owned(),
        ),
        (
            "triaged_at",
            ColumnDef::new(AlertIncidents::TriagedAt)
                .big_integer()
                .null()
                .to_owned(),
        ),
    ]
}

fn add_column(mut column: ColumnDef) -> TableAlterStatement {
    Table::alter()
        .table(AlertIncidents::Table)
        .add_column(&mut column)
        .to_owned()
}

fn resolved_index() -> IndexCreateStatement {
    Index::create()
        .if_not_exists()
        .name(RESOLVED_INDEX)
        .table(AlertIncidents::Table)
        .col(AlertIncidents::OrgId)
        .col(AlertIncidents::ResolvedAt)
        .to_owned()
}

/// Fills existing security cases once the migrations committed, so `alert_incidents` is locked
/// only page by page; a finished backfill is recorded and never runs again.
pub(crate) async fn backfill_once(db: &DatabaseConnection) -> Result<(), DbErr> {
    let manager = SchemaManager::new(db);
    // A history marked applied without its tables, as some tests build, has nothing to fill.
    if !manager.has_table("kv_store").await? || !manager.has_column(TABLE, "triaged_at").await? {
        return Ok(());
    }
    let backend = db.get_database_backend();
    if db
        .query_one(backend.build(&backfill_marker()))
        .await?
        .is_some()
    {
        return Ok(());
    }
    backfill(db).await?;
    db.execute(backend.build(&record_backfill())).await?;
    Ok(())
}

/// Fills security cases page by page, each page's updates in their own transaction.
async fn backfill(db: &DatabaseConnection) -> Result<(), DbErr> {
    let backend = db.get_database_backend();
    let mut after = String::new();
    loop {
        let rows = db.query_all(backend.build(&cases_after(&after))).await?;
        let Some(last) = rows.last() else {
            return Ok(());
        };
        after = last.try_get("", "id")?;
        let cases: Vec<Case> = rows.iter().filter_map(Case::from_row).collect();
        let timelines = timelines_of(db, &cases).await?;
        let page = db.begin().await?;
        for case in &cases {
            let events = timelines
                .get(&(case.org_id.clone(), case.id.clone()))
                .map_or(&[][..], Vec::as_slice);
            let filled = Filled::of(case.resolved, case.acknowledged_at, events);
            if !filled.is_empty() {
                page.execute(backend.build(&fill(case, filled))).await?;
            }
        }
        page.commit().await?;
    }
}

/// An id bound as `bpchar`, the type of the `char(27)` id columns, so Postgres keeps their index.
fn id_value(id: &str) -> SimpleExpr {
    Func::cast_as(id, Alias::new("bpchar")).into()
}

/// The columns a case still lacks; a case the server already filled is never overwritten.
fn unfilled() -> Condition {
    Condition::all()
        .add(Expr::col(AlertIncidents::Verdict).is_null())
        .add(Expr::col(AlertIncidents::ResolvedBy).is_null())
        .add(Expr::col(AlertIncidents::TriagedAt).is_null())
}

fn cases_after(after: &str) -> SelectStatement {
    Query::select()
        .columns([
            AlertIncidents::Id,
            AlertIncidents::OrgId,
            AlertIncidents::Status,
            AlertIncidents::AcknowledgedAt,
        ])
        .from(AlertIncidents::Table)
        .and_where(Expr::col(AlertIncidents::SecurityCase).eq(true))
        .and_where(Expr::col(AlertIncidents::Id).gt(id_value(after)))
        .cond_where(unfilled())
        .order_by(AlertIncidents::Id, Order::Asc)
        .limit(PAGE_SIZE)
        .to_owned()
}

/// The page's timelines; ids are unique across orgs, so the org is matched when they are read.
fn timelines_stmt(cases: &[Case]) -> SelectStatement {
    Query::select()
        .columns([
            IncidentEvents::OrgId,
            IncidentEvents::IncidentId,
            IncidentEvents::Events,
        ])
        .from(IncidentEvents::Table)
        .and_where(
            Expr::col(IncidentEvents::IncidentId).is_in(cases.iter().map(|c| id_value(&c.id))),
        )
        .to_owned()
}

async fn timelines_of<C: ConnectionTrait>(
    db: &C,
    cases: &[Case],
) -> Result<HashMap<(String, String), Vec<IncidentEvent>>, DbErr> {
    if cases.is_empty() {
        return Ok(HashMap::new());
    }
    let stmt = timelines_stmt(cases);
    let mut out = HashMap::new();
    for row in db.query_all(db.get_database_backend().build(&stmt)).await? {
        let org_id: String = row.try_get("", "org_id")?;
        let incident_id: String = row.try_get("", "incident_id")?;
        let events = row
            .try_get::<serde_json::Value>("", "events")
            .map_err(|e| e.to_string())
            .and_then(|raw| timeline(&org_id, &incident_id, raw));
        match events {
            Ok(events) => {
                out.insert((org_id, incident_id), events);
            }
            Err(e) => log::warn!(
                "[MIGRATION] case {org_id}/{incident_id}: unreadable timeline, filled without \
                 it: {e}"
            ),
        }
    }
    Ok(out)
}

/// A stored timeline's readable events; an entry that does not parse is skipped, not the rest.
fn timeline(
    org_id: &str,
    incident_id: &str,
    raw: serde_json::Value,
) -> Result<Vec<IncidentEvent>, String> {
    let serde_json::Value::Array(items) = raw else {
        return Err("not an array".to_string());
    };
    let total = items.len();
    let events: Vec<IncidentEvent> = items
        .into_iter()
        .filter_map(|item| serde_json::from_value(item).ok())
        .collect();
    if events.len() < total {
        log::warn!(
            "[MIGRATION] case {org_id}/{incident_id}: skipped {} unreadable timeline entries",
            total - events.len()
        );
    }
    Ok(events)
}

fn fill(case: &Case, filled: Filled) -> UpdateStatement {
    Query::update()
        .table(AlertIncidents::Table)
        .values([
            (AlertIncidents::Verdict, filled.verdict.into()),
            (AlertIncidents::ResolvedBy, filled.resolved_by.into()),
            (AlertIncidents::TriagedAt, filled.triaged_at.into()),
        ])
        .and_where(Expr::col(AlertIncidents::OrgId).eq(case.org_id.as_str()))
        .and_where(Expr::col(AlertIncidents::Id).eq(id_value(&case.id)))
        .cond_where(unfilled())
        .to_owned()
}

fn backfill_marker() -> SelectStatement {
    Query::select()
        .column(KvStore::Key)
        .from(KvStore::Table)
        .and_where(Expr::col(KvStore::OrgId).eq(META_ORG_ID))
        .and_where(Expr::col(KvStore::Key).eq(BACKFILL_DONE_KEY))
        .to_owned()
}

fn record_backfill() -> InsertStatement {
    let now = chrono::Utc::now().timestamp_micros();
    Query::insert()
        .into_table(KvStore::Table)
        .columns([
            KvStore::OrgId,
            KvStore::Key,
            KvStore::Value,
            KvStore::CreatedAt,
            KvStore::UpdatedAt,
        ])
        .values_panic([
            META_ORG_ID.into(),
            BACKFILL_DONE_KEY.into(),
            b"done".to_vec().into(),
            now.into(),
            now.into(),
        ])
        .on_conflict(
            OnConflict::columns([KvStore::OrgId, KvStore::Key])
                .do_nothing()
                .to_owned(),
        )
        .to_owned()
}

/// A rolled-back migration drops the columns, so its next `up` must fill them again.
fn forget_backfill() -> DeleteStatement {
    Query::delete()
        .from_table(KvStore::Table)
        .and_where(Expr::col(KvStore::OrgId).eq(META_ORG_ID))
        .and_where(Expr::col(KvStore::Key).eq(BACKFILL_DONE_KEY))
        .to_owned()
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::CaseVerdict;
    use sea_orm::{Database, DatabaseConnection, Statement};

    use super::*;

    async fn exec(db: &DatabaseConnection, sql: &str, values: Vec<sea_orm::Value>) {
        db.execute(Statement::from_sql_and_values(
            db.get_database_backend(),
            sql,
            values,
        ))
        .await
        .unwrap();
    }

    async fn cases_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incidents (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, \
             status TEXT NOT NULL, security_case BOOLEAN NOT NULL DEFAULT FALSE, \
             acknowledged_at BIGINT NULL, resolved_at BIGINT NULL)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "CREATE TABLE incident_events (org_id TEXT NOT NULL, incident_id TEXT NOT NULL, \
             events TEXT NOT NULL, PRIMARY KEY (org_id, incident_id))",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            "CREATE TABLE kv_store (org_id TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, \
             created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, PRIMARY KEY (org_id, key))",
        )
        .await
        .unwrap();
        db
    }

    /// `up`, then the backfill the server runs once every migration committed.
    async fn migrate(db: &DatabaseConnection) {
        Migration.up(&SchemaManager::new(db)).await.unwrap();
        backfill_once(db).await.unwrap();
    }

    async fn case(
        db: &DatabaseConnection,
        id: &str,
        status: &str,
        security: bool,
        events: Vec<IncidentEvent>,
    ) {
        exec(
            db,
            "INSERT INTO alert_incidents (id, org_id, status, security_case) VALUES (?, 'acme', \
             ?, ?)",
            vec![id.into(), status.into(), security.into()],
        )
        .await;
        exec(
            db,
            "INSERT INTO incident_events (org_id, incident_id, events) VALUES ('acme', ?, ?)",
            vec![id.into(), serde_json::to_string(&events).unwrap().into()],
        )
        .await;
    }

    fn at(timestamp: i64, event: IncidentEvent) -> IncidentEvent {
        IncidentEvent { timestamp, ..event }
    }

    async fn filled(db: &DatabaseConnection, id: &str) -> Filled {
        let row = db
            .query_one(Statement::from_sql_and_values(
                db.get_database_backend(),
                "SELECT verdict, resolved_by, triaged_at FROM alert_incidents WHERE id = ?",
                vec![id.into()],
            ))
            .await
            .unwrap()
            .unwrap();
        Filled {
            verdict: row.try_get("", "verdict").unwrap(),
            resolved_by: row.try_get("", "resolved_by").unwrap(),
            triaged_at: row.try_get("", "triaged_at").unwrap(),
        }
    }

    #[tokio::test]
    async fn one_unreadable_timeline_entry_keeps_the_rest() {
        let db = cases_db().await;
        case(&db, "mixed", "resolved", true, vec![]).await;
        let verdict = at(
            90,
            IncidentEvent::verdict("a@acme.io", CaseVerdict::FalsePositive, "admin script"),
        );
        let events = format!("[42, {}]", serde_json::to_string(&verdict).unwrap());
        exec(
            &db,
            "UPDATE incident_events SET events = ? WHERE incident_id = 'mixed'",
            vec![events.into()],
        )
        .await;
        migrate(&db).await;
        assert_eq!(
            filled(&db, "mixed").await.verdict.as_deref(),
            Some("false_positive")
        );
    }

    #[test]
    fn an_earlier_stored_ack_beats_a_later_surviving_event() {
        let events = [at(90, IncidentEvent::comment("a@acme.io", "looking"))];
        assert_eq!(Filled::of(false, Some(20), &events).triaged_at, Some(20));
        assert_eq!(Filled::of(false, Some(120), &events).triaged_at, Some(90));
        assert_eq!(Filled::of(false, Some(20), &[]).triaged_at, Some(20));
    }

    #[test]
    fn postgres_statements() {
        let [(_, verdict), ..] = columns();
        assert_eq!(
            add_column(verdict).to_string(PostgresQueryBuilder),
            r#"ALTER TABLE "alert_incidents" ADD COLUMN "verdict" varchar(32) NULL"#
        );
        assert_eq!(
            resolved_index().to_string(PostgresQueryBuilder),
            r#"CREATE INDEX IF NOT EXISTS "alert_incidents_org_resolved_idx" ON "alert_incidents" ("org_id", "resolved_at")"#
        );
        let (sql, _) = cases_after("k1").build(PostgresQueryBuilder);
        assert!(sql.contains(r#""id" > CAST($2 AS bpchar)"#), "{sql}");
        let case = Case {
            id: "k1".into(),
            org_id: "acme".into(),
            resolved: true,
            acknowledged_at: None,
        };
        let (sql, _) = timelines_stmt(std::slice::from_ref(&case)).build(PostgresQueryBuilder);
        assert!(
            sql.contains(r#""incident_id" IN (CAST($1 AS bpchar))"#),
            "{sql}"
        );
        let (sql, _) = fill(&case, Filled::default()).build(PostgresQueryBuilder);
        assert!(sql.contains(r#""id" = CAST($5 AS bpchar)"#), "{sql}");
    }

    #[tokio::test]
    async fn the_backfill_runs_after_the_ddl_once_and_never_overwrites_a_filled_case() {
        let db = cases_db().await;
        let analyst = "a@acme.io";
        let closed = vec![
            at(40, IncidentEvent::comment(analyst, "looking")),
            at(90, IncidentEvent::resolved(Some(analyst.to_string()))),
        ];
        case(&db, "closed", "resolved", true, closed.clone()).await;
        case(&db, "live", "resolved", true, closed.clone()).await;
        Migration.up(&SchemaManager::new(&db)).await.unwrap();
        assert_eq!(
            filled(&db, "closed").await,
            Filled::default(),
            "up only changes the schema"
        );
        exec(
            &db,
            "UPDATE alert_incidents SET resolved_by = 'b@acme.io' WHERE id = 'live'",
            vec![],
        )
        .await;
        backfill(&db).await.unwrap();
        backfill(&db).await.unwrap();
        let by_analyst = Filled {
            verdict: None,
            resolved_by: Some(analyst.into()),
            triaged_at: Some(40),
        };
        assert_eq!(
            filled(&db, "closed").await,
            by_analyst,
            "a rerun is the same"
        );
        assert_eq!(
            filled(&db, "live").await.resolved_by.as_deref(),
            Some("b@acme.io"),
            "a case the server already filled keeps its values"
        );
        backfill_once(&db).await.unwrap();
        case(&db, "later", "resolved", true, closed).await;
        backfill_once(&db).await.unwrap();
        assert_eq!(
            filled(&db, "later").await,
            Filled::default(),
            "a recorded backfill does not run again"
        );
    }

    #[tokio::test]
    async fn up_fills_cases_from_their_timelines_reruns_and_down_drops_it_all() {
        let db = cases_db().await;
        let analyst = "a@acme.io";
        let closed = vec![
            at(10, IncidentEvent::created()),
            at(40, IncidentEvent::comment(analyst, "looking")),
            at(90, IncidentEvent::resolved(Some(analyst.to_string()))),
            at(
                90,
                IncidentEvent::verdict(analyst, CaseVerdict::FalsePositive, "admin script"),
            ),
        ];
        case(&db, "closed", "resolved", true, closed.clone()).await;
        let mut reopened = closed.clone();
        reopened.push(at(
            95,
            IncidentEvent::reopened(analyst, "Manually reopened"),
        ));
        case(&db, "reopened", "open", true, reopened).await;
        let swept = vec![
            at(10, IncidentEvent::created()),
            at(500, IncidentEvent::auto_closed()),
            at(
                500,
                IncidentEvent::verdict(SYSTEM_USER_EMAIL, CaseVerdict::Undetermined, "quiet"),
            ),
        ];
        case(&db, "swept", "resolved", true, swept).await;
        case(&db, "ops", "resolved", false, closed).await;
        exec(
            &db,
            "INSERT INTO alert_incidents (id, org_id, status, security_case, acknowledged_at) \
             VALUES ('acked', 'acme', 'acknowledged', TRUE, 70)",
            vec![],
        )
        .await;

        let manager = SchemaManager::new(&db);
        migrate(&db).await;
        migrate(&db).await;

        let fp = Filled {
            verdict: Some("false_positive".into()),
            resolved_by: Some(analyst.into()),
            triaged_at: Some(40),
        };
        assert_eq!(filled(&db, "closed").await, fp);
        assert_eq!(
            filled(&db, "reopened").await,
            Filled {
                triaged_at: Some(40),
                ..Filled::default()
            }
        );
        assert_eq!(
            filled(&db, "swept").await,
            Filled {
                verdict: Some("undetermined".into()),
                resolved_by: Some(SYSTEM_USER_EMAIL.into()),
                triaged_at: None,
            }
        );
        assert_eq!(filled(&db, "ops").await, Filled::default());
        assert_eq!(
            filled(&db, "acked").await,
            Filled {
                triaged_at: Some(70),
                ..Filled::default()
            }
        );
        assert!(manager.has_index(TABLE, RESOLVED_INDEX).await.unwrap());

        Migration.down(&manager).await.unwrap();
        for (name, _) in columns() {
            assert!(!manager.has_column(TABLE, name).await.unwrap(), "{name}");
        }
        assert!(!manager.has_index(TABLE, RESOLVED_INDEX).await.unwrap());
        migrate(&db).await;
        assert_eq!(
            filled(&db, "closed").await,
            fp,
            "a rolled-back backfill runs again"
        );
    }
}
