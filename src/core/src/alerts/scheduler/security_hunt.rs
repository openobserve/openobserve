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

//! Scheduled saved hunts: one job per hunt, run under its owner's grants as they stand then.

use config::{
    meta::triggers::{Trigger, TriggerModule, TriggerStatus},
    utils::time::{now_micros, second_micros},
};
#[cfg(feature = "enterprise")]
use {
    chrono::Duration,
    config::{
        cluster::LOCAL_NODE,
        meta::self_reporting::usage::{RunOutcome, TriggerData, TriggerDataType},
    },
    infra::table::security_hunts::Hunt,
    o2_enterprise::enterprise::security::hunts::{
        Assessment, HuntDraft, HuntOutcome, HuntQuerySpec, HuntStatus, LastRun, OnNew, RESULT_CAP,
        RunState, RunStatus, Schedule, TimeRange, assess,
    },
    serde_json::{Map, Value},
};

const RUN_BUDGET_SECS: i64 = 900;
const WRITE_ALLOWANCE_SECS: i64 = 60;
/// How long a job with nothing to run waits before it looks again.
const IDLE_RETRY_SECS: i64 = 86_400;
/// Fields a case opened from a new result keeps.
#[cfg(feature = "enterprise")]
const CASE_EVENT_FIELDS: usize = 50;

/// A stored hunt read back into its parts.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, PartialEq)]
pub struct StoredHunt {
    pub row: Hunt,
    pub draft: HuntDraft,
    pub state: Option<RunState>,
}

#[cfg(feature = "enterprise")]
impl StoredHunt {
    /// Fails on JSON this build cannot read, so a run never acts on half a hunt.
    pub fn parse(row: Hunt) -> Result<Self, String> {
        let read = |what: &str, text: &str| -> Result<Value, String> {
            serde_json::from_str(text).map_err(|e| format!("stored {what} is unreadable: {e}"))
        };
        let techniques: Vec<String> = serde_json::from_value(read("techniques", &row.techniques)?)
            .map_err(|e| format!("stored techniques are unreadable: {e}"))?;
        let time_range: TimeRange = serde_json::from_value(read("time range", &row.time_range)?)
            .map_err(|e| format!("stored time range is unreadable: {e}"))?;
        let queries: Vec<HuntQuerySpec> = serde_json::from_value(read("queries", &row.queries)?)
            .map_err(|e| format!("stored queries are unreadable: {e}"))?;
        let schedule: Option<Schedule> = match row.schedule.as_deref() {
            Some(text) => Some(
                serde_json::from_value(read("schedule", text)?)
                    .map_err(|e| format!("stored schedule is unreadable: {e}"))?,
            ),
            None => None,
        };
        // A last run this build cannot read is only history; the next run starts a baseline.
        let state = row
            .last_run
            .as_deref()
            .and_then(|text| serde_json::from_str(text).ok());
        let draft = HuntDraft {
            name: row.name.clone(),
            hypothesis: row.hypothesis.clone(),
            techniques,
            status: HuntStatus::parse(&row.status),
            outcome: row.outcome.as_deref().and_then(HuntOutcome::parse),
            time_range,
            queries,
            schedule,
            template_id: row.template_id.clone(),
        };
        Ok(Self { row, draft, state })
    }

    /// The row a draft is stored as; the owner, creation time and last run come from `base`.
    pub fn row_of(draft: &HuntDraft, base: Hunt) -> Result<Hunt, String> {
        Ok(Hunt {
            name: draft.name.clone(),
            hypothesis: draft.hypothesis.clone(),
            techniques: to_json(&draft.techniques)?,
            status: draft.status.as_str().to_string(),
            outcome: draft.outcome.map(|o| o.as_str().to_string()),
            time_range: to_json(&draft.time_range)?,
            queries: to_json(&draft.queries)?,
            schedule: draft.schedule.as_ref().map(to_json).transpose()?,
            template_id: draft.template_id.clone(),
            ..base
        })
    }
}

/// What a run decided before it searched anything.
#[cfg(feature = "enterprise")]
#[derive(Debug, PartialEq)]
enum Pass<'a> {
    /// The hunt is gone or unreadable; a delete removes the job, so this only backs off.
    Missing(Option<String>),
    /// Paused, closed or unscheduled; saving it again re-arms the job.
    Idle,
    /// Every earlier claim of this run outlived its lease, so the run is given up.
    Abandoned(&'a StoredHunt),
    Due(&'a StoredHunt),
}

#[cfg(feature = "enterprise")]
impl<'a> Pass<'a> {
    fn decide(
        read: &'a Result<Option<StoredHunt>, String>,
        retries: i32,
        max_retries: i32,
    ) -> Self {
        match read {
            Err(e) => Self::Missing(Some(e.clone())),
            Ok(None) => Self::Missing(None),
            Ok(Some(hunt)) if !hunt.draft.runs_on_schedule() => Self::Idle,
            Ok(Some(hunt)) if retries >= max_retries => Self::Abandoned(hunt),
            Ok(Some(hunt)) => Self::Due(hunt),
        }
    }

    /// Where the job goes next and what its summary row says, given a due run's report.
    fn settle(&self, report: &RunReport, now: i64) -> Outcome {
        match self {
            Self::Missing(error) => Outcome {
                status: RunOutcome::Skipped,
                error: Some(match error {
                    Some(e) => format!("the hunt could not be read: {e}"),
                    None => "the hunt no longer exists".to_string(),
                }),
                next_run_at: now.saturating_add(second_micros(IDLE_RETRY_SECS)),
            },
            Self::Idle => Outcome {
                status: RunOutcome::Skipped,
                error: Some("the hunt is paused, closed or has no schedule".to_string()),
                next_run_at: now.saturating_add(second_micros(IDLE_RETRY_SECS)),
            },
            Self::Abandoned(hunt) => Outcome {
                status: RunOutcome::Error,
                error: Some(
                    "earlier attempts outlived their lease without finishing this run".to_string(),
                ),
                next_run_at: next_by_interval(now, hunt),
            },
            Self::Due(hunt) => Outcome {
                status: match report.status {
                    RunStatus::Succeeded => RunOutcome::Succeeded,
                    RunStatus::Skipped => RunOutcome::Skipped,
                    RunStatus::Error => RunOutcome::Error,
                },
                error: report.error.clone(),
                next_run_at: next_by_interval(now, hunt),
            },
        }
    }
}

/// What a run reports and where it leaves the job.
#[cfg(feature = "enterprise")]
#[derive(Debug, PartialEq)]
struct Outcome {
    status: RunOutcome,
    error: Option<String>,
    next_run_at: i64,
}

/// What one due run found.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, PartialEq)]
struct RunReport {
    status: RunStatus,
    error: Option<String>,
    results: u64,
    /// None when the run did not search, so the last digests stay.
    assessment: Option<Assessment>,
    /// The first new row, as a case would open from it.
    first_new: Option<NewRow>,
}

#[cfg(feature = "enterprise")]
impl RunReport {
    fn skipped(reason: String) -> Self {
        Self {
            status: RunStatus::Skipped,
            error: Some(reason),
            results: 0,
            assessment: None,
            first_new: None,
        }
    }

    fn failed(error: String) -> Self {
        Self {
            status: RunStatus::Error,
            ..Self::skipped(error)
        }
    }

    /// A failed run that keeps the last digests, so the next run finds the same results new.
    fn undelivered(self, error: String) -> Self {
        Self {
            status: RunStatus::Error,
            error: Some(error),
            assessment: None,
            first_new: None,
            ..self
        }
    }

    fn new_count(&self) -> u64 {
        self.assessment.as_ref().map_or(0, |a| a.new)
    }

    /// The state the next run compares against; a run that did not search keeps the last digests.
    fn state(&self, at: i64, previous: Option<&RunState>, case_id: Option<String>) -> RunState {
        let digests = match &self.assessment {
            Some(a) => Some(a.digests.clone()),
            None => previous.and_then(|p| p.digests.clone()),
        };
        RunState {
            last: LastRun {
                at,
                status: self.status,
                results: self.results,
                new: self.new_count(),
                error: self.error.clone(),
                case_id,
            },
            digests,
        }
    }
}

/// A result row with where it came from.
#[cfg(feature = "enterprise")]
#[derive(Debug, Clone, PartialEq)]
struct NewRow {
    stream: String,
    /// Microseconds; the run's time when the row carries none.
    at: i64,
    fields: Map<String, Value>,
}

/// How long the scheduler keeps a run's claim alive: its budget plus room to write.
pub(super) fn claim_lifetime_secs() -> i64 {
    RUN_BUDGET_SECS + WRITE_ALLOWANCE_SECS
}

/// The job of a scheduled hunt, due one interval from `now`.
pub fn hunt_trigger(org_id: &str, hunt_id: &str, interval_minutes: u32, now: i64) -> Trigger {
    Trigger {
        org: org_id.to_string(),
        module: TriggerModule::SecurityHunt,
        module_key: hunt_id.to_string(),
        next_run_at: now.saturating_add(second_micros(i64::from(interval_minutes) * 60)),
        status: TriggerStatus::Waiting,
        ..Default::default()
    }
}

/// The job write of a save: a new interval arms, a stopped schedule disarms, else it is kept.
pub fn job_write(
    org_id: &str,
    hunt_id: &str,
    was: Option<u32>,
    next: Option<u32>,
    now: i64,
) -> infra::table::security_hunts::JobWrite {
    use infra::table::security_hunts::JobWrite;

    match (was, next) {
        (was, Some(minutes)) if was != Some(minutes) => {
            JobWrite::Arm(hunt_trigger(org_id, hunt_id, minutes, now))
        }
        (Some(_), None) => JobWrite::Disarm(hunt_trigger(org_id, hunt_id, 0, now)),
        _ => JobWrite::Keep,
    }
}

/// The interval a stored hunt runs on; an unreadable row counts as unscheduled, so a save arms.
#[cfg(feature = "enterprise")]
pub fn scheduled_interval(row: &Hunt) -> Option<u32> {
    let hunt = StoredHunt::parse(row.clone()).ok()?;
    hunt.draft
        .schedule
        .filter(|_| hunt.draft.runs_on_schedule())
        .map(|s| s.interval_minutes)
}

pub async fn disarm(org_id: &str, hunt_id: &str) -> Result<(), anyhow::Error> {
    infra::scheduler::delete(org_id, TriggerModule::SecurityHunt, hunt_id).await?;
    Ok(())
}

/// Why the owner may not run these queries now, or None; an OpenFGA outage is `Err`.
#[cfg(feature = "enterprise")]
pub async fn owner_refusal(
    org_id: &str,
    owner: &str,
    queries: &[HuntQuerySpec],
) -> Result<Option<String>, anyhow::Error> {
    match crate::security::try_security_allowed(org_id, owner, "GET").await {
        Ok(true) => {}
        Ok(false) => {
            return Ok(Some(format!(
                "the hunt owner {owner} no longer holds Security read"
            )));
        }
        Err(e) => anyhow::bail!("the permission service did not answer: {e:?}"),
    }
    let names = unreadable_sources(org_id, owner, queries).await?;
    Ok((!names.is_empty())
        .then(|| format!("the hunt owner {owner} may not read {}", names.join(", "))))
}

/// The sources of these queries `user_id` may not read; an OpenFGA outage is `Err`.
#[cfg(feature = "enterprise")]
pub async fn unreadable_sources(
    org_id: &str,
    user_id: &str,
    queries: &[HuntQuerySpec],
) -> Result<Vec<String>, anyhow::Error> {
    use crate::authz::{Denial, QuerySource, authorize_query_sources};

    let mut sources = Vec::new();
    for query in queries {
        match query {
            HuntQuerySpec::Cross { plans, .. } => {
                sources.extend(plans.iter().map(|plan| QuerySource::Stream {
                    org_id: org_id.to_string(),
                    stream_type: config::meta::stream::StreamType::Logs,
                    name: plan.stream.clone(),
                }));
            }
            HuntQuerySpec::Sql { sql, .. } => sources.push(QuerySource::Sql {
                org_id: org_id.to_string(),
                sql: sql.clone(),
                default_type: config::meta::stream::StreamType::Logs,
            }),
        }
    }
    let admitted = match authorize_query_sources(user_id, &sources).await {
        Ok(()) => return Ok(Vec::new()),
        Err(denied) => crate::security::admit_security_sources(user_id, denied).await,
    };
    let Err(denied) = admitted else {
        return Ok(Vec::new());
    };
    if let Some(outage) = denied.any_outage() {
        anyhow::bail!("the permission service did not answer: {outage:?}");
    }
    Ok(denied
        .denials
        .iter()
        .map(|d| match d {
            Denial::Stream(s) => s.name.clone(),
            Denial::Unparseable { source, .. } => source.clone(),
            other => format!("{other:?}"),
        })
        .collect())
}

#[cfg(feature = "enterprise")]
pub(super) async fn handle_triggers(
    trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    let started_at = now_micros();
    let read = read_hunt(&trigger).await;
    let pass = Pass::decide(
        &read,
        trigger.retries,
        infra::scheduler::get_scheduler_max_retries(),
    );
    let mut report = match &pass {
        Pass::Due(hunt) => {
            let budget = time_left(trigger.start_time, started_at);
            tokio::time::timeout(budget, run(&trigger.org, hunt, started_at))
                .await
                .unwrap_or_else(|_| {
                    RunReport::failed(format!("the run went past its {RUN_BUDGET_SECS}s budget"))
                })
        }
        _ => RunReport::skipped(String::new()),
    };
    let finished_at = now_micros();
    if let Pass::Due(hunt) = &pass {
        // Only the claim's holder records, or a reclaimed run would notify twice.
        let cfg = config::get_config();
        let held = infra::scheduler::keep_alive_claim(
            &trigger,
            cfg.limit.alert_schedule_timeout,
            cfg.limit.report_schedule_timeout,
        )
        .await?;
        if !held {
            log::warn!(
                "[security_hunt] lost the claim for {}/{} before recording the run",
                trigger.org,
                trigger.module_key
            );
            return Ok(());
        }
        let previous_case = hunt.state.as_ref().and_then(|s| s.last.case_id.clone());
        let case_id = match deliver(&trigger.org, hunt, &report).await {
            Ok(case_id) => case_id,
            Err(e) => {
                report = report.undelivered(e);
                previous_case
            }
        };
        let state = report.state(finished_at, hunt.state.as_ref(), case_id);
        record(&trigger.org, &hunt.row.id, &state).await;
    }
    let outcome = pass.settle(&report, finished_at);
    let row = trigger_data(
        &trigger,
        &outcome,
        &report,
        (started_at, finished_at),
        trace_id,
    );
    trigger.status = TriggerStatus::Waiting;
    trigger.retries = 0;
    trigger.next_run_at = outcome.next_run_at;
    trigger.data = String::new();
    if !infra::scheduler::complete_claim(trigger).await? {
        log::warn!(
            "[security_hunt] lost the claim for {}/{}; a later claim owns this run",
            row.org,
            row.key
        );
        return Ok(());
    }
    usage_reporting::publish_triggers_usage(row);
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
pub(super) async fn handle_triggers(
    _trace_id: &str,
    mut trigger: Trigger,
) -> Result<(), anyhow::Error> {
    trigger.status = TriggerStatus::Waiting;
    trigger.retries = 0;
    trigger.next_run_at = now_micros().saturating_add(second_micros(IDLE_RETRY_SECS));
    infra::scheduler::complete_claim(trigger).await?;
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn read_hunt(trigger: &Trigger) -> Result<Option<StoredHunt>, String> {
    let conn = infra::db::get_orm_client_ro().await;
    match infra::table::security_hunts::get(conn, &trigger.org, &trigger.module_key).await {
        Ok(Some(row)) => StoredHunt::parse(row).map(Some),
        Ok(None) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// Checks the owner's grants, then runs every query over the hunt's window as the owner.
#[cfg(feature = "enterprise")]
async fn run(org_id: &str, hunt: &StoredHunt, now: i64) -> RunReport {
    if let Err(e) = search_service::gate::check_org_search_allowed(org_id) {
        return RunReport::failed(e.to_string());
    }
    match owner_refusal(org_id, &hunt.row.owner, &hunt.draft.queries).await {
        Ok(None) => {}
        Ok(Some(reason)) => return RunReport::skipped(reason),
        Err(e) => return RunReport::failed(e.to_string()),
    }
    let window = hunt.draft.time_range.window(now);
    let mut rows: Vec<(String, Value)> = Vec::new();
    let mut partial = false;
    for (i, query) in hunt.draft.queries.iter().enumerate() {
        let Some(sql) = query.run_sql() else {
            continue;
        };
        match search(org_id, &hunt.row.owner, sql, window).await {
            Ok((hits, cut)) => {
                partial |= cut;
                let stream = query.primary_stream().unwrap_or_default();
                rows.extend(
                    hits.into_iter()
                        .map(|hit| (row_stream(&hit, &stream), tagged(i, hit))),
                );
            }
            Err(e) => return RunReport::failed(format!("query {} failed: {e}", i + 1)),
        }
    }
    report_of(hunt, rows, partial, now)
}

/// Rows from two queries never share a digest, even when their columns match.
#[cfg(feature = "enterprise")]
fn tagged(query: usize, hit: Value) -> Value {
    serde_json::json!({ "q": query, "row": hit })
}

/// A cross-source row names its own source; a SQL row takes its query's stream.
#[cfg(feature = "enterprise")]
fn row_stream(hit: &Value, fallback: &str) -> String {
    hit.get("zo_source")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

#[cfg(feature = "enterprise")]
fn report_of(hunt: &StoredHunt, rows: Vec<(String, Value)>, partial: bool, now: i64) -> RunReport {
    let tagged: Vec<Value> = rows.iter().map(|(_, row)| row.clone()).collect();
    let previous = hunt.state.as_ref().and_then(|s| s.digests.as_deref());
    let assessment = assess(previous, &tagged);
    let first_new = assessment
        .first_new
        .and_then(|i| rows.get(i))
        .map(|(stream, row)| new_row(stream, row, now));
    RunReport {
        status: RunStatus::Succeeded,
        error: partial.then(|| "some results are partial".to_string()),
        results: rows.len() as u64,
        assessment: Some(assessment),
        first_new,
    }
}

#[cfg(feature = "enterprise")]
fn new_row(stream: &str, tagged: &Value, now: i64) -> NewRow {
    let hit = tagged.get("row").cloned().unwrap_or(Value::Null);
    let at = hit
        .get("_timestamp")
        .and_then(Value::as_i64)
        .filter(|ts| *ts > 0)
        .unwrap_or(now);
    let fields = match hit {
        Value::Object(map) => map.into_iter().take(CASE_EVENT_FIELDS).collect(),
        _ => Map::new(),
    };
    NewRow {
        stream: stream.to_string(),
        at,
        fields,
    }
}

/// One search as the owner on a Background querier, since a scheduler node has none of its own.
#[cfg(feature = "enterprise")]
async fn search(
    org_id: &str,
    owner: &str,
    sql: String,
    window: (i64, i64),
) -> Result<(Vec<Value>, bool), infra::errors::Error> {
    let input = search_input(org_id, owner, sql, window);
    let res = search_service::grpc_search::grpc_search(input)
        .await
        .and_then(|output| output.into_response())?;
    Ok((res.hits, res.is_partial || !res.function_error.is_empty()))
}

/// A partitioned search, so the querier streams the window instead of collecting it whole.
#[cfg(feature = "enterprise")]
fn search_input(
    org_id: &str,
    owner: &str,
    sql: String,
    (start, end): (i64, i64),
) -> search_service::input::SearchInput {
    use config::meta::search::{AgentOptions, AgentSearchMode, Request};

    let req = Request::new(sql, start, end)
        .with_size(RESULT_CAP)
        .with_timeout(RUN_BUDGET_SECS)
        .with_agent_options(AgentOptions {
            mode: AgentSearchMode::Partition,
            ..Default::default()
        });
    let trace_id = config::ider::generate_trace_id();
    search_service::input::SearchInput::internal(
        &trace_id,
        org_id,
        config::meta::stream::StreamType::Logs,
        req,
    )
    .with_user_id(Some(owner))
}

/// Notifies the owner or files a case for new results; the case they went to, or why it failed.
#[cfg(feature = "enterprise")]
async fn deliver(
    org_id: &str,
    hunt: &StoredHunt,
    report: &RunReport,
) -> Result<Option<String>, String> {
    deliver_with(
        hunt,
        report,
        |new| notify_owner(org_id, hunt, new),
        |row, new, previous| async move { file_case(org_id, hunt, &row, new, previous).await },
    )
    .await
    .inspect_err(|e| log::error!("[security_hunt] {org_id}/{}: {e}", hunt.row.id))
}

#[cfg(feature = "enterprise")]
async fn deliver_with<N, NF, C, CF>(
    hunt: &StoredHunt,
    report: &RunReport,
    notify: N,
    file: C,
) -> Result<Option<String>, String>
where
    N: FnOnce(u64) -> NF,
    NF: std::future::Future<Output = Result<(), String>>,
    C: FnOnce(NewRow, u64, Option<String>) -> CF,
    CF: std::future::Future<Output = Result<String, anyhow::Error>>,
{
    let previous_case = hunt.state.as_ref().and_then(|s| s.last.case_id.clone());
    let (Some(schedule), Some(row)) = (&hunt.draft.schedule, &report.first_new) else {
        return Ok(previous_case);
    };
    let new = report.new_count();
    match schedule.on_new {
        OnNew::Notify => notify(new).await.map(|()| previous_case),
        OnNew::Case => file(row.clone(), new, previous_case)
            .await
            .map(Some)
            .map_err(|e| format!("the new results could not be filed as a case: {e}")),
    }
}

/// The email names the hunt and the count only, so no Security data leaves the gate.
#[cfg(feature = "enterprise")]
async fn notify_owner(org_id: &str, hunt: &StoredHunt, new: u64) -> Result<(), String> {
    let cfg = config::get_config();
    if !cfg.smtp.smtp_enabled {
        return Ok(());
    }
    let link = format!(
        "{}{}/web/security/hunts?org_identifier={org_id}",
        cfg.common.web_url, cfg.common.base_uri
    );
    let subject = format!("Hunt \"{}\" found {new} new results", hunt.row.name);
    let text = format!("{subject}.\n\nOpen the hunt: {link}\n");
    let html = format!(
        "<p>{}.</p><p><a href=\"{link}\">Open the hunt</a></p>",
        html_escape(&subject)
    );
    let email = config::meta::destinations::Email {
        recipients: vec![hunt.row.owner.clone()],
    };
    crate::alerts::alert::send_email_notification(&subject, &email, Some(text), html)
        .await
        .map(|_| ())
        .map_err(|e| format!("the owner could not be emailed: {e}"))
}

/// Adds to the case the last run opened while it is open, else opens one.
#[cfg(feature = "enterprise")]
async fn file_case(
    org_id: &str,
    hunt: &StoredHunt,
    row: &NewRow,
    new: u64,
    previous: Option<String>,
) -> Result<String, anyhow::Error> {
    use config::meta::alerts::incidents::{IncidentSeverity, SYSTEM_USER_EMAIL};

    use crate::alerts::incidents::{CaseEvent, EventCaseOpening, attach_event_to_case};

    let open = match previous {
        Some(id) => infra::table::alert_incidents::get(org_id, &id)
            .await?
            .filter(|case| case.status != "resolved")
            .map(|case| case.id),
        None => None,
    };
    let event = CaseEvent {
        stream: row.stream.clone(),
        at: row.at,
        fields: row.fields.clone(),
        opening: EventCaseOpening {
            severity: Some(IncidentSeverity::P3),
            entities: Vec::new(),
            note: Some(format!(
                "Scheduled hunt \"{}\" found {new} new results",
                hunt.row.name
            )),
        },
    };
    let title = format!("Hunt: {}", hunt.row.name);
    let case = attach_event_to_case(
        org_id,
        open.as_deref(),
        Some(&title),
        &event,
        SYSTEM_USER_EMAIL,
    )
    .await?;
    Ok(case.id)
}

#[cfg(feature = "enterprise")]
async fn record(org_id: &str, hunt_id: &str, state: &RunState) {
    let Ok(text) = serde_json::to_string(state) else {
        return;
    };
    let conn = infra::db::get_orm_client_rw().await;
    if let Err(e) = infra::table::security_hunts::set_last_run(conn, org_id, hunt_id, &text).await {
        log::error!("[security_hunt] could not record the run of {org_id}/{hunt_id}: {e}");
    }
}

#[cfg(feature = "enterprise")]
fn next_by_interval(now: i64, hunt: &StoredHunt) -> i64 {
    let minutes = hunt.draft.schedule.map_or(
        i64::from(o2_enterprise::enterprise::security::hunts::MIN_SCHEDULE_MINUTES),
        |s| i64::from(s.interval_minutes),
    );
    now.saturating_add(second_micros(minutes * 60))
}

/// Counted from the claim, since time spent queued for a worker uses up the same keep-alive.
#[cfg(feature = "enterprise")]
fn time_left(claimed_at: Option<i64>, now: i64) -> std::time::Duration {
    let deadline = claimed_at
        .unwrap_or(now)
        .saturating_add(second_micros(RUN_BUDGET_SECS));
    std::time::Duration::from_micros(u64::try_from(deadline.saturating_sub(now)).unwrap_or(0))
}

#[cfg(feature = "enterprise")]
fn to_json<T: serde::Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

#[cfg(feature = "enterprise")]
fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

#[cfg(feature = "enterprise")]
fn trigger_data(
    trigger: &Trigger,
    outcome: &Outcome,
    report: &RunReport,
    (started_at, finished_at): (i64, i64),
    trace_id: &str,
) -> TriggerData {
    TriggerData {
        _timestamp: finished_at,
        org: trigger.org.clone(),
        module: TriggerDataType::SecurityHunt,
        key: format!("security_hunt/{}", trigger.module_key),
        next_run_at: outcome.next_run_at,
        is_realtime: trigger.is_realtime,
        is_silenced: trigger.is_silenced,
        status: outcome.status.clone(),
        start_time: started_at,
        end_time: finished_at,
        retries: trigger.retries,
        error: outcome.error.clone(),
        delay_in_secs: Some(Duration::microseconds(started_at - trigger.next_run_at).num_seconds()),
        evaluation_took_in_secs: Some((finished_at - started_at) as f64 / 1_000_000.0),
        source_node: Some(LOCAL_NODE.name.clone()),
        scheduler_trace_id: Some(trace_id.to_string()),
        actual_value: Some(report.results as f64),
        group_size: Some(i32::try_from(report.new_count()).unwrap_or(i32::MAX)),
        siem: Some(true),
        ..Default::default()
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use serde_json::json;

    use super::*;

    const NOW: i64 = 1_700_000_000_000_000;
    const MINUTE: i64 = 60_000_000;

    fn row(status: &str, schedule: Option<&str>) -> Hunt {
        Hunt {
            id: "h1".into(),
            org_id: "acme".into(),
            name: "LOLBins".into(),
            hypothesis: String::new(),
            techniques: r#"["T1218"]"#.into(),
            status: status.into(),
            outcome: None,
            owner: "hunter@acme.io".into(),
            time_range: r#"{"relativeMinutes":60}"#.into(),
            queries: r#"[{"kind":"sql","sql":"SELECT * FROM \"sysmon_process\"","stream":"sysmon_process"}]"#
                .into(),
            schedule: schedule.map(str::to_string),
            last_run: None,
            template_id: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn stored(status: &str, schedule: Option<&str>) -> StoredHunt {
        StoredHunt::parse(row(status, schedule)).unwrap()
    }

    const NOTIFY: &str = r#"{"intervalMinutes":360,"onNew":"notify"}"#;

    #[test]
    fn a_stored_hunt_reads_back_into_the_draft_it_was_saved_from() {
        let hunt = stored("active", Some(NOTIFY));
        assert!(hunt.draft.runs_on_schedule());
        assert_eq!(hunt.draft.techniques, ["T1218"]);
        let again = StoredHunt::row_of(&hunt.draft, hunt.row.clone()).unwrap();
        assert_eq!(StoredHunt::parse(again).unwrap(), hunt);
        let mut broken = row("active", Some(NOTIFY));
        broken.queries = "[{".into();
        assert!(StoredHunt::parse(broken).unwrap_err().contains("queries"));
        let mut stale = row("active", Some(NOTIFY));
        stale.last_run = Some("not json".into());
        assert!(
            StoredHunt::parse(stale).unwrap().state.is_none(),
            "a baseline again"
        );
    }

    #[test]
    fn a_run_is_decided_by_the_hunt_its_schedule_and_the_retry_budget() {
        let due = Ok(Some(stored("active", Some(NOTIFY))));
        assert!(matches!(Pass::decide(&due, 0, 3), Pass::Due(_)));
        assert!(matches!(Pass::decide(&due, 3, 3), Pass::Abandoned(_)));
        for idle in [
            stored("paused", Some(NOTIFY)),
            stored("closed", Some(NOTIFY)),
            stored("active", None),
        ] {
            assert_eq!(Pass::decide(&Ok(Some(idle)), 0, 3), Pass::Idle);
        }
        assert_eq!(Pass::decide(&Ok(None), 0, 3), Pass::Missing(None));
        let unreadable = Err("down".to_string());
        assert_eq!(
            Pass::decide(&unreadable, 0, 3),
            Pass::Missing(Some("down".into()))
        );
    }

    #[test]
    fn a_due_run_re_arms_on_its_interval_and_idle_ones_look_again_in_a_day() {
        let hunt = stored("active", Some(NOTIFY));
        let done = RunReport {
            status: RunStatus::Succeeded,
            error: None,
            results: 9,
            assessment: None,
            first_new: None,
        };
        let out = Pass::Due(&hunt).settle(&done, NOW);
        assert_eq!(out.status, RunOutcome::Succeeded);
        assert_eq!(out.next_run_at, NOW + 360 * MINUTE);
        let refused = RunReport::skipped("the hunt owner may not read x".into());
        let out = Pass::Due(&hunt).settle(&refused, NOW);
        assert_eq!(
            (out.status, out.error.as_deref()),
            (RunOutcome::Skipped, Some("the hunt owner may not read x"))
        );
        assert_eq!(
            out.next_run_at,
            NOW + 360 * MINUTE,
            "a refused run keeps its cadence"
        );
        for pass in [Pass::Idle, Pass::Missing(None)] {
            let out = pass.settle(&done, NOW);
            assert_eq!(out.status, RunOutcome::Skipped);
            assert_eq!(out.next_run_at, NOW + 1440 * MINUTE);
        }
        let out = Pass::Abandoned(&hunt).settle(&done, NOW);
        assert_eq!(out.status, RunOutcome::Error);
    }

    #[test]
    fn new_results_are_counted_against_the_last_run_and_the_first_one_opens_the_case() {
        let rows = |n: usize| -> Vec<(String, Value)> {
            (0..n)
                .map(|i| {
                    let hit = json!({"_timestamp": 100 + i as i64, "image": format!("p{i}.exe")});
                    ("sysmon_process".to_string(), tagged(0, hit))
                })
                .collect()
        };
        let mut hunt = stored("active", Some(NOTIFY));
        let first = report_of(&hunt, rows(8), false, NOW);
        assert_eq!((first.results, first.new_count()), (8, 0), "the baseline");
        assert!(first.first_new.is_none());
        hunt.state = Some(first.state(NOW, None, None));

        let second = report_of(&hunt, rows(9), true, NOW);
        assert_eq!((second.results, second.new_count()), (9, 1));
        assert_eq!(second.error.as_deref(), Some("some results are partial"));
        let new = second.first_new.clone().unwrap();
        assert_eq!((new.stream.as_str(), new.at), ("sysmon_process", 108));
        assert_eq!(new.fields["image"], "p8.exe");

        let skipped = RunReport::skipped("refused".into());
        let kept = skipped.state(NOW, hunt.state.as_ref(), Some("c1".into()));
        assert_eq!(kept.digests, hunt.state.as_ref().unwrap().digests);
        assert_eq!(kept.last.case_id.as_deref(), Some("c1"));
        assert_eq!(kept.last.status, RunStatus::Skipped);
    }

    #[test]
    fn a_row_keeps_its_source_and_a_row_without_time_takes_the_runs() {
        assert_eq!(
            row_stream(&json!({"zo_source": "okta_auth"}), "x"),
            "okta_auth"
        );
        assert_eq!(row_stream(&json!({"n": 1}), "vpc_flow"), "vpc_flow");
        let aggregate = new_row(
            "vpc_flow",
            &tagged(1, json!({"dstaddr": "45.137.21.9"})),
            NOW,
        );
        assert_eq!(aggregate.at, NOW);
        let wide: Map<String, Value> = (0..80).map(|i| (format!("f{i}"), json!(i))).collect();
        let capped = new_row("s", &tagged(0, Value::Object(wide)), NOW);
        assert_eq!(capped.fields.len(), CASE_EVENT_FIELDS);
        assert_ne!(
            o2_enterprise::enterprise::security::hunts::row_digest(&tagged(0, json!({"a": 1}))),
            o2_enterprise::enterprise::security::hunts::row_digest(&tagged(1, json!({"a": 1}))),
            "one row from two queries is two results"
        );
    }

    #[test]
    fn the_job_is_keyed_by_the_hunt_and_due_one_interval_out() {
        let trigger = hunt_trigger("acme", "h1", 60, NOW);
        assert_eq!(trigger.module, TriggerModule::SecurityHunt);
        assert_eq!(
            (trigger.org.as_str(), trigger.module_key.as_str()),
            ("acme", "h1")
        );
        assert_eq!(trigger.next_run_at, NOW + 60 * MINUTE);
        assert_eq!(
            claim_lifetime_secs(),
            RUN_BUDGET_SECS + WRITE_ALLOWANCE_SECS
        );
        assert_eq!(time_left(Some(NOW - 5 * MINUTE), NOW).as_secs(), 600);
    }

    #[test]
    fn a_save_arms_on_a_new_interval_and_disarms_a_stopped_schedule() {
        use infra::table::security_hunts::JobWrite;

        let write = |was, next| job_write("acme", "h1", was, next, NOW);
        assert!(matches!(
            write(None, Some(60)),
            JobWrite::Arm(t) if t.module_key == "h1" && t.next_run_at == NOW + 60 * MINUTE
        ));
        assert!(matches!(write(Some(30), Some(60)), JobWrite::Arm(_)));
        assert!(
            matches!(write(Some(60), Some(60)), JobWrite::Keep),
            "keeps its next run"
        );
        assert!(matches!(write(Some(60), None), JobWrite::Disarm(t) if t.module_key == "h1"));
        assert!(matches!(write(None, None), JobWrite::Keep));
    }

    #[test]
    fn a_save_compares_with_the_stored_schedule_so_a_paused_row_is_armed_again() {
        use infra::table::security_hunts::JobWrite;

        assert_eq!(scheduled_interval(&row("active", Some(NOTIFY))), Some(360));
        assert_eq!(scheduled_interval(&row("paused", Some(NOTIFY))), None);
        assert_eq!(scheduled_interval(&row("active", None)), None);
        let mut broken = row("active", Some(NOTIFY));
        broken.queries = "[{".into();
        assert_eq!(scheduled_interval(&broken), None);
        let paused = row("paused", Some(NOTIFY));
        let resaved = job_write("acme", "h1", scheduled_interval(&paused), Some(360), NOW);
        assert!(
            matches!(resaved, JobWrite::Arm(_)),
            "a stale active save re-arms"
        );
    }

    #[test]
    fn a_scheduled_search_runs_partitioned_on_a_querier_as_the_owner() {
        use config::meta::search::AgentSearchMode;

        let input = search_input("acme", "hunter@acme.io", "SELECT 1".into(), (1, 2));
        let mode = input.req.agent_options.as_ref().map(|o| o.mode);
        assert_eq!(mode, Some(AgentSearchMode::Partition));
        assert_eq!(
            (
                input.req.query.start_time,
                input.req.query.end_time,
                input.req.query.size
            ),
            (1, 2, RESULT_CAP)
        );
        assert_eq!(input.req.timeout, RUN_BUDGET_SECS);
    }

    #[test]
    fn new_results_whose_case_failed_stay_new_for_the_next_run() {
        let rows = |n: usize| -> Vec<(String, Value)> {
            (0..n)
                .map(|i| ("s".to_string(), tagged(0, json!({"n": i}))))
                .collect()
        };
        let mut hunt = stored("active", Some(NOTIFY));
        hunt.state = Some(report_of(&hunt, rows(1), false, NOW).state(NOW, None, None));
        let found = report_of(&hunt, rows(2), false, NOW);
        assert_eq!(found.new_count(), 1);
        let failed = found.undelivered("db down".into());
        let state = failed.state(NOW, hunt.state.as_ref(), None);
        assert_eq!(state.last.status, RunStatus::Error);
        assert_eq!(state.last.error.as_deref(), Some("db down"));
        assert_eq!(state.digests, hunt.state.as_ref().unwrap().digests);
        hunt.state = Some(state);
        let again = report_of(&hunt, rows(2), false, NOW);
        assert_eq!(again.new_count(), 1, "the result is still new");
        let out = Pass::Due(&hunt).settle(&failed, NOW);
        assert_eq!(out.status, RunOutcome::Error);
    }

    #[tokio::test]
    async fn new_results_whose_email_failed_stay_new_for_the_next_run() {
        let rows = |n: usize| -> Vec<(String, Value)> {
            (0..n)
                .map(|i| ("s".to_string(), tagged(0, json!({"n": i}))))
                .collect()
        };
        let mut hunt = stored("active", Some(NOTIFY));
        hunt.state =
            Some(report_of(&hunt, rows(1), false, NOW).state(NOW, None, Some("c0".into())));
        let found = report_of(&hunt, rows(2), false, NOW);
        let no_case = |_: NewRow, _: u64, _: Option<String>| async { anyhow::bail!("no case") };
        let smtp_down = |_: u64| async { Err("the owner could not be emailed: 550".to_string()) };
        let sent = deliver_with(&hunt, &found, smtp_down, no_case).await;
        assert_eq!(sent, Err("the owner could not be emailed: 550".to_string()));
        let failed = found.clone().undelivered(sent.unwrap_err());
        let state = failed.state(NOW, hunt.state.as_ref(), None);
        assert_eq!(state.digests, hunt.state.as_ref().unwrap().digests);
        let emailed = |_: u64| async { Ok(()) };
        let sent = deliver_with(&hunt, &found, emailed, no_case).await;
        assert_eq!(
            sent,
            Ok(Some("c0".to_string())),
            "a sent email keeps the last case"
        );
    }

    #[test]
    fn the_summary_row_is_siem_marked_and_carries_the_counts() {
        let trigger = hunt_trigger("acme", "h1", 60, NOW);
        let outcome = Outcome {
            status: RunOutcome::Succeeded,
            error: None,
            next_run_at: NOW,
        };
        let report = RunReport {
            status: RunStatus::Succeeded,
            error: None,
            results: 9,
            assessment: Some(Assessment {
                new: 1,
                first_new: Some(8),
                digests: vec![],
            }),
            first_new: None,
        };
        let data = trigger_data(&trigger, &outcome, &report, (NOW, NOW + 1), "t");
        assert_eq!(data.module, TriggerDataType::SecurityHunt);
        assert_eq!(data.key, "security_hunt/h1");
        assert_eq!(data.siem, Some(true));
        assert_eq!((data.actual_value, data.group_size), (Some(9.0), Some(1)));
        assert_eq!(html_escape("<a & \"b\">"), "&lt;a &amp; &quot;b&quot;&gt;");
    }
}
