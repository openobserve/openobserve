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

//! The response record — one per subject firing, so notes and cause work without an incident.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    policy::{Channel, PageContact},
    push::PushedDevice,
    subject::SubjectRef,
};
use crate::meta::alerts::priority::AlertPriority;

/// The run a record's ladder starts on. A record written before handoffs
/// restarted the ladder carries no run at all and is on this one, so `None` and
/// `Some(1)` mean the same thing and must never be compared directly.
pub const FIRST_LADDER_RUN: i32 = 1;

/// The run a handoff moves a record onto. Handing a page over starts the ladder
/// again rather than resuming it: the rungs the previous responder climbed say
/// nothing about whether the new one has answered.
pub fn next_ladder_run(current: Option<i32>) -> i32 {
    current.unwrap_or(FIRST_LADDER_RUN) + 1
}

/// The longest a page can be quieted for — a day, longer than any shift.
/// Snoozing does not claim the page, so somebody who quiets one should not keep
/// it quiet past their own tenure of it.
pub const MAX_SNOOZE_MINUTES: i64 = 24 * 60;

/// When a snooze of `minutes` starting at `now` ends, or `None` if that is not
/// a snooze this product will make.
///
/// The multiplication is the whole risk: `minutes` arrives from a request body,
/// and `minutes * 60 * 1_000_000` overflows an i64 north of 150 000 years. A
/// debug build panics; a release build wraps, silencing a live page until an
/// instant in the past or the impossibly far future.
pub fn snooze_until(now: i64, minutes: i64) -> Option<i64> {
    if !(1..=MAX_SNOOZE_MINUTES).contains(&minutes) {
        return None;
    }
    minutes
        .checked_mul(60 * 1_000_000)
        .and_then(|micros| now.checked_add(micros))
}

/// Where the ladder's clock sits after a snooze.
///
/// Rungs are measured from the anchor, so pausing the ladder pushes the anchor
/// forward by the length of the pause and the rungs resume in order instead of
/// all firing when the quiet lapses.
///
/// The push is measured from where the quiet already reaches, not from `from`.
/// Adding the whole duration to an already-pushed clock made two 60-minute
/// snoozes a minute apart read as awake at 62m but stay silent until 130m —
/// and pressing snooze twice is an ordinary gesture.
///
/// Never moves backwards: shortening a snooze must not drag a rung in front of
/// the moment the ladder already promised it. `escalate_now` cancels by calling
/// with `from == until`, which lands here as a no-op.
pub fn snoozed_ladder_anchor(
    existing_anchor: Option<i64>,
    opened_at: i64,
    already_quiet_until: Option<i64>,
    from: i64,
    until: i64,
) -> i64 {
    let quiet_reaches = already_quiet_until.unwrap_or(from).max(from);
    existing_anchor.unwrap_or(opened_at) + (until - quiet_reaches).max(0)
}

/// Where the ladder's clock sits when a snooze ends early at `now`: as if it had been that short.
pub fn unsnoozed_ladder_anchor(
    existing_anchor: Option<i64>,
    opened_at: i64,
    snoozed_until: Option<i64>,
    now: i64,
) -> i64 {
    let unused = snoozed_until.map_or(0, |until| (until - now).max(0));
    existing_anchor.unwrap_or(opened_at) - unused
}

/// Lifecycle of a response record: `triggered → triaged → acknowledged →
/// resolved`. `triaged` comes from the L0 agent and is skipped entirely when
/// the agent is absent or disabled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResponseState {
    Triggered,
    Triaged,
    Acknowledged,
    Resolved,
}

/// Why this team was paged.
///
/// A database goes down and five services break. The owner fixes the database;
/// the impacted teams contain the blast radius on their own service. Different
/// jobs, so they get different records, and each team acks and resolves its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResponderRole {
    Owner,
    Impacted,
}

impl ResponderRole {
    /// Durable storage id. **Never reorder or reuse.**
    pub fn to_i32(&self) -> i32 {
        match self {
            Self::Owner => 1,
            Self::Impacted => 2,
        }
    }

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Owner),
            2 => Some(Self::Impacted),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Impacted => "impacted",
        }
    }
}

impl std::fmt::Display for ResponderRole {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// What a timeline entry records.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResponseEventKind {
    /// Engine bookkeeping: record opened, ladder advanced, timer fired.
    Sys,
    /// A notification was dispatched to somebody.
    Page,
    Ack,
    /// Free text written by a responder.
    Note,
    /// Agent or human root-cause analysis.
    Rca,
    /// Ownership passed from one responder to another.
    Handoff,
    /// The underlying condition cleared.
    Recovery,
    /// A lifecycle transition.
    State,
    /// The ladder ran out of rungs and nobody had acknowledged. Its own kind
    /// because "this page was never answered by anyone" is the outcome the
    /// product most needs to count.
    Exhausted,
    /// One page, to one person, on one channel — the machine-readable half of
    /// the ledger, and why a crash part-way through a rung does not re-page the
    /// people it already reached. Kept off the human timeline: a responder wants
    /// one "paged ana, bo" line, not a row per address.
    Delivery,
    /// The L0 agent's structured verdict. Its own kind because this is the
    /// durable copy of a machine's *recommendation*, and "why was I not paged"
    /// has to be answerable from it.
    AiVerdict,
    /// A verdict raised this firing's severity. Records the severity asked for
    /// beside the one applied: a clamped promotion is two facts, and a responder
    /// woken by one is owed both.
    SeverityPromoted,
    /// The condition fired again so soon after recovering that the engine
    /// treated it as the same unstable firing and did not page.
    ///
    /// Its own kind because "this was dampened" is the one thing a smoothed
    /// record must not hide. A timeline showing only the page it did send is a
    /// timeline that lies about what happened.
    Flapped,
    /// A phone said a push reached it or rang; it never moves the ladder.
    DeviceReceipt,
    /// The push relay's licence is lapsing, so push stops on a date.
    PushStopsWarning,
}

impl ResponseState {
    /// Durable storage id. **Never reorder or reuse.**
    pub fn to_i32(&self) -> i32 {
        match self {
            Self::Triggered => 1,
            Self::Triaged => 2,
            Self::Acknowledged => 3,
            Self::Resolved => 4,
        }
    }

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Triggered),
            2 => Some(Self::Triaged),
            3 => Some(Self::Acknowledged),
            4 => Some(Self::Resolved),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Triggered => "triggered",
            Self::Triaged => "triaged",
            Self::Acknowledged => "acknowledged",
            Self::Resolved => "resolved",
        }
    }

    pub fn is_terminal(&self) -> bool {
        matches!(self, Self::Resolved)
    }

    /// Whether the ladder should still be climbing. Acknowledged is
    /// deliberately NOT escalating — somebody took it — but it is still open.
    /// See `is_unresolved`; conflating the two loses acknowledged records.
    pub fn is_escalating(&self) -> bool {
        matches!(self, Self::Triggered | Self::Triaged)
    }

    /// Whether this is still somebody's problem — what the list and the action
    /// buttons ask. An acknowledged page has an owner and no ladder, and still
    /// has to be closed by a human.
    pub fn is_unresolved(&self) -> bool {
        !self.is_terminal()
    }
}

impl ResponseEventKind {
    /// Durable storage id. **Never reorder or reuse.**
    pub fn to_i32(&self) -> i32 {
        match self {
            Self::Sys => 1,
            Self::Page => 2,
            Self::Ack => 3,
            Self::Note => 4,
            Self::Rca => 5,
            Self::Handoff => 6,
            Self::Recovery => 7,
            Self::State => 8,
            Self::Exhausted => 9,
            Self::Delivery => 10,
            Self::AiVerdict => 11,
            Self::SeverityPromoted => 12,
            Self::Flapped => 13,
            Self::DeviceReceipt => 14,
            Self::PushStopsWarning => 15,
        }
    }

    pub fn from_i32(v: i32) -> Option<Self> {
        match v {
            1 => Some(Self::Sys),
            2 => Some(Self::Page),
            3 => Some(Self::Ack),
            4 => Some(Self::Note),
            5 => Some(Self::Rca),
            6 => Some(Self::Handoff),
            7 => Some(Self::Recovery),
            8 => Some(Self::State),
            9 => Some(Self::Exhausted),
            10 => Some(Self::Delivery),
            11 => Some(Self::AiVerdict),
            12 => Some(Self::SeverityPromoted),
            13 => Some(Self::Flapped),
            14 => Some(Self::DeviceReceipt),
            15 => Some(Self::PushStopsWarning),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Sys => "sys",
            Self::Page => "page",
            Self::Ack => "ack",
            Self::Note => "note",
            Self::Rca => "rca",
            Self::Handoff => "handoff",
            Self::Recovery => "recovery",
            Self::State => "state",
            Self::Exhausted => "exhausted",
            Self::Delivery => "delivery",
            Self::AiVerdict => "ai_verdict",
            Self::SeverityPromoted => "severity_promoted",
            Self::Flapped => "flapped",
            Self::DeviceReceipt => "device_receipt",
            Self::PushStopsWarning => "push_stops_warning",
        }
    }

    /// True for entries a person wrote, as opposed to engine bookkeeping.
    /// The UI shows these by default and folds the rest away.
    pub fn is_human_authored(&self) -> bool {
        matches!(self, Self::Note | Self::Ack | Self::Handoff)
    }

    /// True for entries that exist only so the engine can dedup its own
    /// retries. Not hidden — `list_deliveries` reads them — but kept off the
    /// timeline: a rung that paged eight people on two channels is one line to
    /// a human and sixteen rows to the engine.
    pub fn is_ledger_only(&self) -> bool {
        matches!(self, Self::Delivery)
    }
}

/// One entry on a record's timeline.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ResponseEvent {
    pub kind: ResponseEventKind,
    /// Microseconds.
    pub at: i64,
    /// Email of the person, or a system actor like `o2-engine` / `o2-sre`.
    pub actor: String,
    pub body: String,
    /// The rung this page belongs to, as its delay from `opened_at`.
    ///
    /// This IS the delivery ledger: `plan` will not re-send a delay already
    /// sent, which is what makes replays safe. A delay survives a policy being
    /// reordered or renamed; a positional index would not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rung_micros: Option<i64>,
    /// The ladder run this page belongs to.
    ///
    /// A rung delay alone is not a ledger key once a page can change hands: the
    /// previous owner's rung at +5m must not read as the new owner's rung at
    /// +5m having already fired. Absent means the first run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ladder_run: Option<i32>,
    /// Who a `Delivery` entry was addressed to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recipient: Option<String>,
    /// The channel it went out on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub channel: Option<Channel>,
    /// Whether the transport took it. `false` is a recorded failure, which is
    /// the answer to "did the page reach them" — not the absence of one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered: Option<bool>,
    /// Per destination, the template a shared-path send rendered with; empty for other sends.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub templates: Vec<SentTemplate>,
    /// Per device, what a push send's devices answered; empty for other sends.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub devices: Vec<PushedDevice>,
}

/// One destination's template on a delivery, as the send log line names it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SentTemplate {
    pub destination: String,
    /// Empty when the send carried no rendered template (a platform resolve or a legacy body).
    pub template_name: String,
    /// `explicit`, `destination`, `org_default`, `compiled`, `platform_resolve` or `legacy`.
    pub template_source: String,
}

impl ResponseEvent {
    pub fn new(
        kind: ResponseEventKind,
        at: i64,
        actor: impl Into<String>,
        body: impl Into<String>,
    ) -> Self {
        Self {
            kind,
            at,
            actor: actor.into(),
            body: body.into(),
            rung_micros: None,
            ladder_run: None,
            recipient: None,
            channel: None,
            delivered: None,
            templates: Vec::new(),
            devices: Vec::new(),
        }
    }

    pub fn at_rung(mut self, rung_micros: i64) -> Self {
        self.rung_micros = Some(rung_micros);
        self
    }

    pub fn in_run(mut self, ladder_run: i32) -> Self {
        self.ladder_run = Some(ladder_run);
        self
    }

    /// Records who one page was addressed to and whether it landed.
    pub fn delivered_to(
        mut self,
        recipient: impl Into<String>,
        channel: Channel,
        delivered: bool,
    ) -> Self {
        self.recipient = Some(recipient.into());
        self.channel = Some(channel);
        self.delivered = Some(delivered);
        self
    }

    /// Records the templates the shared path rendered this delivery with.
    pub fn with_templates(mut self, templates: Vec<SentTemplate>) -> Self {
        self.templates = templates;
        self
    }

    /// Marks a rung's own entry as one the transport lost outright.
    ///
    /// Carries the one fact the ladder cannot reconstruct from the per-recipient
    /// rows: this rung had real recipients and reached none of them. A rung that
    /// resolved to nobody does not get it — that rung is spent, and this one is
    /// not.
    pub fn reached_nobody(mut self) -> Self {
        self.delivered = Some(false);
        self
    }

    /// Whether this entry is a rung of `ladder_run` that was tried and lost to
    /// the transport, and so has not really been sent.
    pub fn is_unreached_rung(&self, ladder_run: i32) -> bool {
        self.kind == ResponseEventKind::Page
            && self.delivered == Some(false)
            && self.run() == ladder_run
    }

    /// Which run this entry belongs to. Entries written before the ladder
    /// could restart carry none, and belong to the first run.
    pub fn run(&self) -> i32 {
        self.ladder_run.unwrap_or(FIRST_LADDER_RUN)
    }

    /// Whether this entry says `recipient` was already reached on `channel` for
    /// one rung of one run — the dedup key a replay checks. A failed attempt
    /// deliberately does not match: a crash between two sends must retry the
    /// page that did not land, and only that one.
    pub fn is_delivery_of(
        &self,
        ladder_run: i32,
        rung_micros: i64,
        recipient: &str,
        channel: Channel,
    ) -> bool {
        self.kind == ResponseEventKind::Delivery
            && self.delivered == Some(true)
            && self.run() == ladder_run
            && self.rung_micros == Some(rung_micros)
            && self.recipient.as_deref() == Some(recipient)
            && self.channel == Some(channel)
    }
}

fn owner_role() -> ResponderRole {
    ResponderRole::Owner
}
/// Why a page turned out to happen.
///
/// A fixed list rather than free text, so the next firing of the same rule can
/// say "3× config change". Free text fragments into near-duplicates and never
/// groups. Nuance goes in `cause_note`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResolutionCause {
    ConfigChangeOrDeploy,
    CapacityOrLoad,
    DependencyFailure,
    ExpectedOrMaintenance,
    NoisyThreshold,
    DataOrIngestionIssue,
    GenuineDefect,
    /// Deliberately offered. A responder who cannot say why must be able to
    /// close the record honestly instead of picking a plausible-looking cause,
    /// which would poison every future firing's history.
    StillUnknown,
}

impl ResolutionCause {
    pub const ALL: [Self; 8] = [
        Self::ConfigChangeOrDeploy,
        Self::CapacityOrLoad,
        Self::DependencyFailure,
        Self::ExpectedOrMaintenance,
        Self::NoisyThreshold,
        Self::DataOrIngestionIssue,
        Self::GenuineDefect,
        Self::StillUnknown,
    ];

    /// Stable wire value. Persisted, so changing one loses history.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::ConfigChangeOrDeploy => "config_change_or_deploy",
            Self::CapacityOrLoad => "capacity_or_load",
            Self::DependencyFailure => "dependency_failure",
            Self::ExpectedOrMaintenance => "expected_or_maintenance",
            Self::NoisyThreshold => "noisy_threshold",
            Self::DataOrIngestionIssue => "data_or_ingestion_issue",
            Self::GenuineDefect => "genuine_defect",
            Self::StillUnknown => "still_unknown",
        }
    }

    pub fn from_str_opt(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|c| c.as_str() == s)
    }
}

impl std::fmt::Display for ResolutionCause {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The record itself, as the API and the UI see it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = OnCallResponse)]
pub struct Response {
    pub id: String,
    pub org_id: String,
    pub subject: SubjectRef,
    /// The team that owns this firing, or `None` when routing found nobody.
    ///
    /// A teamless record pages nobody — no policy, no rotation, no ladder — and
    /// exists so the firing appears beside the ones that did page. Handing it to
    /// a team gives it an owner and starts its ladder (R-D6).
    #[serde(default)]
    pub team_id: Option<String>,
    /// What the page is about. Kept on the record so it survives the alert
    /// being renamed or deleted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Why it happened, captured at resolve — the history the next firing of
    /// this rule reads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause: Option<ResolutionCause>,
    /// The sentence beside the structured cause. One dropdown plus one line is
    /// the whole ask — anything longer does not get filled in at 3am.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cause_note: Option<String>,
    /// Quiet until this instant, in micros.
    ///
    /// Not an acknowledgement: snoozing says "I know, stop shouting", not "I
    /// have this". The record stays open and unowned and the ladder resumes when
    /// it expires — which is what makes it safe to offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    /// Where step delays count from: `opened_at`, moved by a snooze or a triage-held first page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ladder_anchor: Option<i64>,
    /// Which run of the ladder the record is on.
    ///
    /// Handing a page to another person or team starts a new run, and the ledger
    /// is read per run — which is what makes the receiving responder's ladder
    /// begin at its first rung. Absent means the first run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ladder_run: Option<i32>,
    /// `AlertPriority::to_i32` — the same scale alerts already use.
    pub priority: i32,
    #[serde(default = "owner_role")]
    pub responder_role: ResponderRole,
    /// When the ladder ran out with nobody answering. `None` while it is still
    /// climbing, or if somebody took it first.
    ///
    /// Deliberately NOT a `ResponseState`. An exhausted page can still be
    /// acknowledged and resolved, so a lifecycle state would force a false
    /// either/or: exhaustion is a property of the ladder, the state is a
    /// property of the human.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exhausted_at: Option<i64>,
    /// For an impacted record, the owner record it was opened alongside.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_response_id: Option<String>,
    /// Who triggered the page by hand; every send re-checks their secret use. `None` is a system
    /// firing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(ignore)]
    pub requested_by: Option<String>,
    pub state: ResponseState,
    pub opened_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acked_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
    /// Set only when this firing also produced an incident. A record is never
    /// owned by an incident, so this stays `None` for most firings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub incident_id: Option<String>,
    /// Revision of the write this record came from, and what a replica accepts
    /// or refuses a snapshot on. The queue redelivers an unacked message behind
    /// newer ones, so a blind apply lets an older snapshot un-acknowledge a
    /// page that a human already answered.
    #[serde(default)]
    pub updated_at: i64,
}

impl Response {
    /// Manual sends need provenance internally; page readers must not receive the sender's email.
    pub fn for_reader(&self) -> Self {
        let mut response = self.clone();
        response.requested_by = None;
        response
    }

    /// The owning team on a path that only ever runs for a routed record.
    ///
    /// A teamless record never reaches the ladder (R6.2), so the paging path's
    /// reads are unreachable for one. This keeps them one line rather than
    /// eighteen guards, and degrades safely: the empty id misses every lookup,
    /// so the answer is no policy, no rotation, no channel.
    ///
    /// Not for anything that WRITES keyed on the team — `get_or_create` on an
    /// empty id would mint a row for a team that does not exist.
    pub fn team(&self) -> &str {
        self.team_id.as_deref().unwrap_or_default()
    }

    /// How long the page went unacknowledged, in microseconds.
    pub fn time_to_ack(&self) -> Option<i64> {
        self.acked_at.map(|a| a - self.opened_at)
    }

    /// How long the firing stayed open, in microseconds.
    pub fn time_to_resolve(&self) -> Option<i64> {
        self.closed_at.map(|c| c - self.opened_at)
    }

    /// Where the escalation ladder's clock starts.
    pub fn ladder_start(&self) -> i64 {
        self.ladder_anchor.unwrap_or(self.opened_at)
    }

    /// Which run of the ladder is climbing now. Records opened before
    /// handoffs restarted the ladder are on the first.
    pub fn current_run(&self) -> i32 {
        self.ladder_run.unwrap_or(FIRST_LADDER_RUN)
    }

    /// The record as it stands the instant a page changes hands.
    ///
    /// A transfer, not a note: the acknowledgement belonged to whoever gave the
    /// page away, so it is cleared, and the ladder restarts under a new run.
    /// `to_team_id` moves the record to another team; `None` hands it to
    /// somebody on the same one. Either way nobody is auto-acknowledged — a
    /// handoff nobody accepts has to keep chasing.
    pub fn handed_over(&self, to_team_id: Option<&str>, now: i64) -> Self {
        Self {
            team_id: to_team_id
                .map(str::to_string)
                .or_else(|| self.team_id.clone()),
            state: ResponseState::Triggered,
            acked_by: None,
            acked_at: None,
            // A page handed over is being looked at, so the old owner's snooze ends with it.
            snoozed_until: None,
            // A new run has rungs left; a stale `exhausted_at` stops the mid-rung guard firing.
            exhausted_at: None,
            ladder_anchor: Some(now),
            ladder_run: Some(next_ladder_run(self.ladder_run)),
            // The requester's `use` covered the old team's destinations; the new team's are system
            // sends.
            requested_by: match to_team_id {
                Some(team) if self.team_id.as_deref() != Some(team) => None,
                _ => self.requested_by.clone(),
            },
            ..self.clone()
        }
    }

    /// The record paging at `to` from its first step, or `None` when it already pages that loudly
    /// or has nobody to page. An owner keeps the page, and a snooze runs to its end.
    pub fn raised(&self, to: AlertPriority, now: i64) -> Option<Self> {
        let louder = to.to_i32() < self.priority;
        if !louder || self.closed_at.is_some() || self.state.is_terminal() || self.team_id.is_none()
        {
            return None;
        }
        let priority = to.to_i32();
        if self.state == ResponseState::Acknowledged {
            return Some(Self {
                priority,
                ..self.clone()
            });
        }
        let starts = self.snoozed_until.filter(|until| now < *until);
        Some(Self {
            priority,
            state: ResponseState::Triggered,
            exhausted_at: None,
            ladder_anchor: Some(starts.unwrap_or(now)),
            ladder_run: Some(next_ladder_run(self.ladder_run)),
            ..self.clone()
        })
    }

    /// Whether paging is currently suppressed.
    pub fn is_snoozed(&self, now: i64) -> bool {
        self.snoozed_until.is_some_and(|until| now < until)
    }

    /// Whether the ladder is still climbing towards somebody.
    ///
    /// `state.is_escalating()` answers only half: a spent ladder keeps the
    /// `Triggered` state — there is no `Exhausted` state, deliberately — so a
    /// screen reading the state showed "escalating" beside a timeline that said
    /// otherwise. Ask the record, not the enum.
    pub fn is_escalating(&self) -> bool {
        self.state.is_escalating() && self.exhausted_at.is_none()
    }

    /// The ladder ran out and nobody answered. Still open, still somebody's
    /// problem, just with nothing left to try automatically.
    pub fn is_exhausted(&self) -> bool {
        self.exhausted_at.is_some() && !self.state.is_terminal()
    }

    /// The timeline line a joining alert leaves, in the run it belongs to. [pure] [no-fail]
    pub fn new_alert_note(&self, repaged: bool, actor: &str, now: i64) -> ResponseEvent {
        let (body, run) = if repaged {
            (
                "A new alert joined after nobody answered; paging again.",
                next_ladder_run(self.ladder_run),
            )
        } else {
            ("A new alert joined this page.", self.current_run())
        };
        ResponseEvent::new(ResponseEventKind::Sys, now, actor, body).in_run(run)
    }

    /// What a new alert joining this page's incident does to it at `now`. [pure] [no-fail]
    pub fn on_new_alert(&self, now: i64) -> NewAlertEffect {
        if !self.is_exhausted() {
            return NewAlertEffect::Nothing;
        }
        let quiet = self.state == ResponseState::Acknowledged
            || self.is_snoozed(now)
            || now - self.ladder_start() < NEW_ALERT_REPAGE_COOLDOWN_MICROS;
        if quiet {
            NewAlertEffect::NoteOnly
        } else {
            NewAlertEffect::PageAgain
        }
    }
}

/// How long a page's current run must have been going before a joining alert may page again.
pub const NEW_ALERT_REPAGE_COOLDOWN_MICROS: i64 = 30 * 60 * 1_000_000;

/// What a new alert joining an incident does to the incident's page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewAlertEffect {
    /// The ladder ran out unanswered a while ago: run it again.
    PageAgain,
    /// Exhausted but owned, quieted or freshly re-run: say so on the timeline only.
    NoteOnly,
    /// The ladder is still climbing or the page is closed.
    Nothing,
}

// G16 dampens on the re-fire, not the close, and from `closed_at`: a bug delays, never sticks.

/// How long after a record closes a re-fire of the same source counts as the
/// same unstable firing rather than a new one.
///
/// Five minutes: longer than any sane evaluation frequency, so a flapping alert
/// is caught; shorter than the time it takes to read a page, so a condition that
/// genuinely came back still reaches somebody while the first one is fresh.
pub const DEFAULT_FLAP_DAMPENING_SECS: i64 = 300;

/// What a firing should do about the record that already exists for its source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PageDecision {
    /// Nothing open, nothing recently closed. Open a record and page.
    Page,
    /// A record for this source is still open — it IS this firing, and its
    /// ladder is what escalates if nobody answers. Paging again would wake the
    /// same person for the thing they are already holding.
    AlreadyOpen,
    /// The previous record closed less than the dampening window ago: the same
    /// unstable condition coming back, recorded on that record instead of
    /// opening a second one.
    Flap {
        /// The record the flap belongs on. Carried in the value so "dampen"
        /// cannot be spelled without saying which record it dampens onto.
        response_id: String,
        /// How long the recovery held before it came back, in micros. Goes on
        /// the timeline verbatim: "fired again 40s after recovering" is a
        /// different fact from "fired again 4m after recovering".
        recovered_for_micros: i64,
    },
}

/// Whether this firing pages, folds into an open record, or is dampened.
///
/// `latest` is the newest record for this source whatever its state, not the
/// newest *open* one. The close-then-reopen cycle is invisible to a query that
/// only returns open records, which is why the previous rule could not see a
/// flap at all.
///
/// `dampening_micros` of zero or less turns dampening off and restores the
/// previous behaviour exactly — the switch that makes it safe to ship on by
/// default.
///
/// A record whose `closed_at` is missing or in the future is treated as
/// not-recently-closed: a clock that disagrees with itself must cost a
/// duplicate page, never a suppressed one.
pub fn page_decision(latest: Option<&Response>, now: i64, dampening_micros: i64) -> PageDecision {
    let Some(record) = latest else {
        return PageDecision::Page;
    };
    // `closed_at` outranks the state: `AlreadyOpen` on a torn row silences this source for ever.
    if !record.state.is_terminal() && record.closed_at.is_none() {
        return PageDecision::AlreadyOpen;
    }
    if dampening_micros <= 0 {
        return PageDecision::Page;
    }
    let Some(closed_at) = record.closed_at else {
        // Terminal with no close instant is not evidence of recovery, so it does not suppress.
        return PageDecision::Page;
    };
    let recovered_for = now - closed_at;
    if (0..dampening_micros).contains(&recovered_for) {
        PageDecision::Flap {
            response_id: record.id.clone(),
            recovered_for_micros: recovered_for,
        }
    } else {
        PageDecision::Page
    }
}

/// The timeline sentence for one dampened re-fire. Pure and here rather than
/// formatted at the call site, because this string is the entire
/// responder-facing evidence that dampening happened.
pub fn flap_note(recovered_for_micros: i64) -> String {
    let seconds = recovered_for_micros.max(0) / 1_000_000;
    format!(
        "the condition fired again {seconds}s after recovering — dampened as the same unstable \
         firing, so nobody was paged a second time"
    )
}

/// Why blast radius found no downstream team.
///
/// Every one of these used to return an empty list and write nothing, so
/// "nothing depends on this" and "blast radius is broken" looked identical.
/// `NoGraph` is not hypothetical: the service-graph job runs hourly, so a fresh
/// data directory has no graph for its first hour.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NoBlastRadius {
    /// The signal carried no `service` dimension, so there was nothing to ask
    /// the graph about.
    NoServiceDimension,
    /// The graph has no edges at all for the window that was read.
    NoGraph,
    /// The graph has edges, and nothing calls the service that broke.
    NothingCallsIt { service: String },
}

impl NoBlastRadius {
    /// The timeline sentence. Pure and here rather than formatted at the call
    /// site, because it is the entire evidence that blast radius ran at all.
    pub fn note(&self) -> String {
        match self {
            Self::NoServiceDimension => "this signal carries no service, so no downstream teams \
                                         were computed"
                .to_string(),
            Self::NoGraph => "the service graph has no recent data, so no downstream teams were \
                              computed"
                .to_string(),
            Self::NothingCallsIt { service } => {
                format!(
                    "nothing in the service graph calls {service}, so no other team is \
                         downstream of this"
                )
            }
        }
    }
}

// ── Ordered recovery (00-simplified-flow §4) ─────────────────────────────────

/// What the upstream signal recovering means for the records it opened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpstreamRecovery {
    /// Nothing depended on this firing, or every dependent has already
    /// confirmed. The owner's record closes now.
    CloseOwner,
    /// Dependents are still containing the blast radius on their own services.
    /// The owner's record stays open — the incident closes on the slowest
    /// dependent, not on the root cause — and these are what it waits on.
    AwaitDependents { outstanding: Vec<String> },
}

/// Whether the root cause clearing closes the firing, or only tells the
/// dependents about it.
///
/// §4: recovery is ordered. The database being healthy does not mean
/// payment-gateway has replayed its buffered writes, and closing their record
/// on their behalf is how the replay never happens. So the upstream signal is
/// exactly that — a signal.
pub fn upstream_recovery(impacted: &[Response]) -> UpstreamRecovery {
    let outstanding: Vec<String> = impacted
        .iter()
        .filter(|r| !r.state.is_terminal())
        .map(|r| r.id.clone())
        .collect();
    if outstanding.is_empty() {
        UpstreamRecovery::CloseOwner
    } else {
        UpstreamRecovery::AwaitDependents { outstanding }
    }
}

/// Whether confirming `confirmed_id` was the last thing the owner's record was
/// waiting on. Takes the sibling list as it was read *before* the confirmation
/// landed, so the caller need not re-read the set inside a race it cannot win.
pub fn dependents_all_clear(impacted: &[Response], confirmed_id: &str) -> bool {
    !impacted
        .iter()
        .any(|r| r.id != confirmed_id && !r.state.is_terminal())
}

// The team channel gets the record, not the page, unconditionally: a condition stops silently.

/// Where a record has got to, as far as its team's channel is concerned.
///
/// Three stages and no more: the room needs "somebody was woken", "somebody has
/// it" and "it is over, and why". Every rung in between is the ladder's
/// business, and posting them turns a flapping alert into channel noise.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum ChannelPostStage {
    // Variant order is the page's order; `is_behind` compares by it, so never reorder.
    Paged,
    Acknowledged,
    Resolved,
}

impl ChannelPostStage {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Paged => "paged",
            Self::Acknowledged => "acknowledged",
            Self::Resolved => "resolved",
        }
    }

    /// The stage a record in this state is at, or `None` for a state the room
    /// is not told about. `Triaged` is deliberately absent: it means the agent
    /// is still looking, which is not news, and would spend the record's one
    /// message on a state that is over in ninety seconds.
    pub fn of(state: ResponseState) -> Option<Self> {
        match state {
            ResponseState::Triggered => Some(Self::Paged),
            ResponseState::Acknowledged => Some(Self::Acknowledged),
            ResponseState::Resolved => Some(Self::Resolved),
            ResponseState::Triaged => None,
        }
    }

    /// The stage to render for a page in this state, `Triaged` showing as paged (RO-5). [pure]
    pub fn current(state: ResponseState) -> Self {
        Self::of(state).unwrap_or(Self::Paged)
    }

    /// The stage in the words of how the team was contacted. [pure]
    pub fn told(self, contact: Option<PageContact>) -> &'static str {
        match (self, contact) {
            (Self::Paged, Some(PageContact::Emailed)) => "emailed",
            (Self::Paged, Some(PageContact::Notified)) => "notified",
            (Self::Paged, Some(PageContact::NoSteps)) => "not notified",
            _ => self.as_str(),
        }
    }

    /// Whether the page has moved past this stage, so a post of it would be stale (RO-5). [pure]
    pub fn is_behind(self, state: ResponseState) -> bool {
        self < Self::current(state)
    }
}

impl std::fmt::Display for ChannelPostStage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// One message in a team's channel, about one response record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ChannelPost {
    /// What the transport edits by. One per record, for the whole of its life.
    pub key: String,
    pub stage: ChannelPostStage,
    pub title: String,
    pub body: String,
    /// Where to read the whole thing, including the alert that fired.
    pub url: String,
}

/// The prefix every channel-post key carries, so a destination that receives
/// several kinds of message can tell them apart.
pub const CHANNEL_POST_KEY_PREFIX: &str = "o2-oncall-response";

/// The dedup key for a record's channel post: one per record, not per rung and
/// not per ladder run. A record handed to another team is still the same outage
/// to the room, and a second key would post the whole story twice.
pub fn channel_post_key(response_id: &str) -> String {
    format!("{CHANNEL_POST_KEY_PREFIX}:{response_id}")
}

/// How `team` heard about `what`; `None` when all that is known is that a page went out.
pub fn contact_line(contact: Option<PageContact>, team: &str, what: &str, priority: i32) -> String {
    match contact {
        None | Some(PageContact::Paged) => format!("{team} has been paged for {what}."),
        Some(PageContact::Emailed) => format!("{team} has been emailed about {what}."),
        Some(PageContact::Notified) => format!("{team} has been notified about {what}."),
        Some(PageContact::NoSteps) => {
            format!(
                "Not notified about {what}: {team}'s on-call policy has no steps for P{priority}."
            )
        }
    }
}

/// What the room is told about a record right now.
///
/// `detail_url` links to the record rather than reproducing the alert: the
/// record does not carry the rows and values that fired, and a link cannot go
/// stale the way a copied payload can.
pub fn channel_post(
    response: &Response,
    team_name: &str,
    stage: ChannelPostStage,
    contact: Option<PageContact>,
    detail_url: &str,
) -> ChannelPost {
    let what = response
        .title
        .clone()
        .unwrap_or_else(|| response.subject.source_id.clone());
    let title = format!("[{}] {what} — {team_name}", stage.told(contact));

    let mut body = String::with_capacity(256);
    match stage {
        ChannelPostStage::Paged => {
            body.push_str(&contact_line(contact, team_name, &what, response.priority));
            body.push('\n');
            if response.responder_role == ResponderRole::Impacted {
                // Impacted, not owner: "we fix this" versus "we contain a blast radius".
                body.push_str(
                    "This team is impacted rather than the owner: contain the impact on your \
                     service; another team is fixing the cause.\n",
                );
            }
        }
        ChannelPostStage::Acknowledged => {
            let who = response.acked_by.as_deref().unwrap_or("somebody");
            body.push_str(&format!("{who} has it. {what} — {team_name}.\n"));
        }
        ChannelPostStage::Resolved => {
            body.push_str(&format!("Resolved: {what} — {team_name}.\n"));
            // The cause is the only thing the room could not work out for itself, so it stays.
            match response.cause {
                Some(cause) => body.push_str(&format!("Cause: {cause}\n")),
                None => body.push_str("Cause: not recorded\n"),
            }
            if let Some(note) = response
                .cause_note
                .as_deref()
                .filter(|n| !n.trim().is_empty())
            {
                body.push_str(&format!("{note}\n"));
            }
        }
    }
    body.push_str(&format!("\n{detail_url}\n"));

    ChannelPost {
        key: channel_post_key(&response.id),
        stage,
        title,
        body,
        url: detail_url.to_string(),
    }
}

/// What a transport should do with a record's post at this stage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelPostAction {
    /// Nothing has been posted for this record yet. Post it.
    Post,
    /// Revise the message already in the room.
    Edit,
    /// Say nothing.
    Skip,
}

/// Whether this stage goes to the room, and how. `can_edit` is
/// [`super::agent::updates_in_place`] for the channel the post rides.
///
/// - nothing posted yet → **post**, whatever the stage. A record whose opening post was lost still
///   deserves to have its outcome said once.
/// - posted, and the transport can revise what it sent → **edit**.
/// - posted, and it cannot → **skip**. Not "post again": the responder who needs the update is on
///   the page, not in the channel.
pub fn channel_post_action(already_posted: bool, can_edit: bool) -> ChannelPostAction {
    match (already_posted, can_edit) {
        (false, _) => ChannelPostAction::Post,
        (true, true) => ChannelPostAction::Edit,
        (true, false) => ChannelPostAction::Skip,
    }
}

impl std::fmt::Display for ResponseState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::fmt::Display for ResponseEventKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        super::subject::{SubjectRef, SubjectType},
        *,
    };

    const STATES: [ResponseState; 4] = [
        ResponseState::Triggered,
        ResponseState::Triaged,
        ResponseState::Acknowledged,
        ResponseState::Resolved,
    ];

    const KINDS: [ResponseEventKind; 15] = [
        ResponseEventKind::Sys,
        ResponseEventKind::Page,
        ResponseEventKind::Ack,
        ResponseEventKind::Note,
        ResponseEventKind::Rca,
        ResponseEventKind::Handoff,
        ResponseEventKind::Recovery,
        ResponseEventKind::State,
        ResponseEventKind::Exhausted,
        ResponseEventKind::Delivery,
        ResponseEventKind::AiVerdict,
        ResponseEventKind::SeverityPromoted,
        ResponseEventKind::Flapped,
        ResponseEventKind::DeviceReceipt,
        ResponseEventKind::PushStopsWarning,
    ];

    /// The note sits in the run it belongs to: the new run when it re-paged, else the current.
    #[test]
    fn test_a_new_alert_note_is_tagged_with_its_run() {
        let page = Response {
            ladder_run: Some(3),
            ..sample(None, None)
        };
        let repaged = page.new_alert_note(true, "o2-engine", 5);
        let noted = page.new_alert_note(false, "o2-engine", 5);
        assert_eq!(repaged.ladder_run, Some(4));
        assert!(repaged.body.contains("paging again"));
        assert_eq!(noted.ladder_run, Some(3));
        assert_eq!(noted.body, "A new alert joined this page.");
    }

    /// A new alert re-pages an exhausted page only if unowned and its run is 30 minutes old.
    #[test]
    fn test_a_new_alert_pages_again_only_after_the_cooldown() {
        let opened = 1_700_000_000_000_000;
        let later = opened + NEW_ALERT_REPAGE_COOLDOWN_MICROS;
        let open = Response {
            opened_at: opened,
            ..sample(None, None)
        };
        let exhausted = |state: ResponseState| Response {
            state,
            exhausted_at: Some(opened + 1),
            ..open.clone()
        };
        let cases = [
            (
                "exhausted, quiet for 30 minutes",
                exhausted(ResponseState::Triggered),
                later,
                NewAlertEffect::PageAgain,
            ),
            (
                "within 30 minutes",
                exhausted(ResponseState::Triggered),
                later - 1,
                NewAlertEffect::NoteOnly,
            ),
            (
                "acknowledged",
                exhausted(ResponseState::Acknowledged),
                later,
                NewAlertEffect::NoteOnly,
            ),
            (
                "snoozed",
                Response {
                    snoozed_until: Some(later + 1),
                    ..exhausted(ResponseState::Triggered)
                },
                later,
                NewAlertEffect::NoteOnly,
            ),
            (
                "re-run less than 30 minutes ago",
                Response {
                    ladder_anchor: Some(later - 1),
                    ..exhausted(ResponseState::Triggered)
                },
                later,
                NewAlertEffect::NoteOnly,
            ),
            (
                "still climbing",
                open.clone(),
                later,
                NewAlertEffect::Nothing,
            ),
            (
                "resolved",
                exhausted(ResponseState::Resolved),
                later,
                NewAlertEffect::Nothing,
            ),
        ];
        for (case, record, now, want) in cases {
            assert_eq!(record.on_new_alert(now), want, "{case}");
        }
    }

    #[test]
    fn test_responder_role_ids_are_pinned() {
        assert_eq!(ResponderRole::Owner.to_i32(), 1);
        assert_eq!(ResponderRole::Impacted.to_i32(), 2);
        for r in [ResponderRole::Owner, ResponderRole::Impacted] {
            assert_eq!(ResponderRole::from_i32(r.to_i32()), Some(r));
        }
        assert_eq!(ResponderRole::from_i32(0), None);
        assert_eq!(ResponderRole::from_i32(3), None);
    }

    /// Records written before impacted paging existed carry no role, and must
    /// load as the owner rather than as somebody else's blast radius.
    #[test]
    fn test_a_record_without_a_role_is_an_owner() {
        let json = r#"{"id":"r","org_id":"default","subject":{"subject_type":"alert","source_id":"al","firing":1},"team_id":"t","priority":2,"state":"triggered","opened_at":1}"#;
        let r: Response = serde_json::from_str(json).unwrap();
        assert_eq!(r.responder_role, ResponderRole::Owner);
        assert_eq!(r.origin_response_id, None);
    }

    #[test]
    fn test_impacted_record_round_trips_with_its_origin() {
        let mut r = sample(None, None);
        r.responder_role = ResponderRole::Impacted;
        r.origin_response_id = Some("resp_origin".into());
        let back: Response = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(back, r);
        assert!(serde_json::to_string(&r).unwrap().contains("impacted"));
    }

    #[test]
    fn test_state_storage_ids_are_pinned() {
        assert_eq!(ResponseState::Triggered.to_i32(), 1);
        assert_eq!(ResponseState::Triaged.to_i32(), 2);
        assert_eq!(ResponseState::Acknowledged.to_i32(), 3);
        assert_eq!(ResponseState::Resolved.to_i32(), 4);
    }

    #[test]
    fn test_event_kind_storage_ids_are_pinned() {
        let expected = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
        for (k, want) in KINDS.iter().zip(expected) {
            assert_eq!(k.to_i32(), want, "{k} moved");
        }
    }

    /// A4-R14: the phone's receipt and the licence warning take ids 14 and 15.
    #[test]
    fn test_the_push_kinds_take_ids_14_and_15() {
        for (k, id, name) in [
            (ResponseEventKind::DeviceReceipt, 14, "device_receipt"),
            (
                ResponseEventKind::PushStopsWarning,
                15,
                "push_stops_warning",
            ),
        ] {
            assert_eq!((k.to_i32(), k.as_str()), (id, name));
            assert!(!k.is_ledger_only() && !k.is_human_authored(), "{k}");
        }
    }

    /// The L0 agent's two entries, both on the human timeline: "why was I
    /// paged" and "why was I *not* paged" are answered from them, and the
    /// second question matters more.
    #[test]
    fn test_the_agents_entries_are_on_the_timeline_and_not_written_by_a_person() {
        for k in [
            ResponseEventKind::AiVerdict,
            ResponseEventKind::SeverityPromoted,
        ] {
            assert!(!k.is_human_authored(), "{k} is the agent's, not a person's");
            assert!(!k.is_ledger_only(), "{k} is what a responder reads at 3am");
        }
        assert_eq!(ResponseEventKind::AiVerdict.as_str(), "ai_verdict");
        assert_eq!(
            ResponseEventKind::SeverityPromoted.as_str(),
            "severity_promoted"
        );
    }

    #[test]
    fn test_storage_ids_round_trip_and_reject_junk() {
        for s in STATES {
            assert_eq!(ResponseState::from_i32(s.to_i32()), Some(s));
        }
        for k in KINDS {
            assert_eq!(ResponseEventKind::from_i32(k.to_i32()), Some(k));
        }
        assert_eq!(ResponseState::from_i32(0), None);
        assert_eq!(ResponseState::from_i32(5), None);
        assert_eq!(ResponseEventKind::from_i32(0), None);
        assert_eq!(ResponseEventKind::from_i32(16), None);
    }

    /// A late event must never reopen a record a human already closed. Which
    /// states may follow which is enforced in the `state` filters on
    /// `oncall_responses::acknowledge` and `hand_over`, so two racing
    /// responders are decided by the database. This pins what the enum owns.
    #[test]
    fn test_resolved_is_terminal() {
        assert!(ResponseState::Resolved.is_terminal());
        for s in STATES {
            assert_eq!(s.is_terminal(), s == ResponseState::Resolved);
        }
    }

    /// The ladder keeps escalating until somebody takes the ball; triage by
    /// the agent is not somebody taking the ball.
    #[test]
    fn test_open_states_are_the_ones_still_escalating() {
        assert!(ResponseState::Triggered.is_escalating());
        assert!(ResponseState::Triaged.is_escalating());
        assert!(!ResponseState::Acknowledged.is_escalating());
        assert!(!ResponseState::Resolved.is_escalating());
    }

    #[test]
    fn test_human_authored_kinds_are_what_a_person_wrote() {
        for k in [
            ResponseEventKind::Note,
            ResponseEventKind::Ack,
            ResponseEventKind::Handoff,
        ] {
            assert!(k.is_human_authored(), "{k} is written by a person");
        }
        for k in [
            ResponseEventKind::Sys,
            ResponseEventKind::Page,
            ResponseEventKind::Recovery,
            ResponseEventKind::State,
            ResponseEventKind::Rca,
            ResponseEventKind::Exhausted,
            ResponseEventKind::Delivery,
            ResponseEventKind::AiVerdict,
            ResponseEventKind::SeverityPromoted,
            ResponseEventKind::DeviceReceipt,
            ResponseEventKind::PushStopsWarning,
        ] {
            assert!(!k.is_human_authored(), "{k} is machine-generated");
        }
    }

    /// A rung that pages eight people on two channels is one line to a
    /// responder and sixteen rows to the engine. Only the engine's rows are
    /// kept off the timeline.
    #[test]
    fn test_only_delivery_rows_are_kept_off_the_timeline() {
        assert!(ResponseEventKind::Delivery.is_ledger_only());
        for k in KINDS.iter().filter(|k| **k != ResponseEventKind::Delivery) {
            assert!(!k.is_ledger_only(), "{k} belongs on the timeline");
        }
    }

    #[test]
    fn test_serializes_as_snake_case() {
        for s in STATES {
            let json = serde_json::to_string(&s).unwrap();
            assert_eq!(json, format!(r#""{}""#, s.as_str()));
            assert_eq!(serde_json::from_str::<ResponseState>(&json).unwrap(), s);
        }
        for k in KINDS {
            let json = serde_json::to_string(&k).unwrap();
            assert_eq!(json, format!(r#""{}""#, k.as_str()));
            assert_eq!(serde_json::from_str::<ResponseEventKind>(&json).unwrap(), k);
        }
    }

    #[test]
    fn test_event_carries_an_optional_rung() {
        let plain = ResponseEvent::new(ResponseEventKind::Note, 10, "ana@o2.ai", "looking");
        assert_eq!(plain.rung_micros, None);
        assert!(
            !serde_json::to_string(&plain)
                .unwrap()
                .contains("rung_micros"),
            "an absent rung must not appear in the payload"
        );

        let paged = ResponseEvent::new(ResponseEventKind::Page, 10, "o2-engine", "sms sent")
            .at_rung(300_000_000);
        assert_eq!(paged.rung_micros, Some(300_000_000));
        let back: ResponseEvent =
            serde_json::from_str(&serde_json::to_string(&paged).unwrap()).unwrap();
        assert_eq!(back, paged);
    }

    /// The bug this pins: a handoff left the previous owner's pages in the
    /// ledger, so the receiving team's first rung read as already sent and
    /// nobody on it was woken.
    #[test]
    fn test_a_rung_from_an_earlier_run_is_not_this_run_s_ledger() {
        let first = ResponseEvent::new(ResponseEventKind::Page, 10, "o2-engine", "paged ana@o2.ai")
            .at_rung(0)
            .in_run(FIRST_LADDER_RUN);
        assert_eq!(first.run(), FIRST_LADDER_RUN);
        assert_ne!(first.run(), 2, "run 2's rung 0 has not fired");

        // Written before the ladder could restart, so it belongs to the first run, not this one.
        let legacy =
            ResponseEvent::new(ResponseEventKind::Page, 10, "o2-engine", "paged ana@o2.ai")
                .at_rung(0);
        assert_eq!(legacy.ladder_run, None);
        assert_eq!(legacy.run(), FIRST_LADDER_RUN);
    }

    /// A crash between two sends in one rung must retry the page that did not
    /// land and skip the one that did — the dedup is keyed per person and per
    /// channel, not per rung.
    #[test]
    fn test_only_a_page_that_landed_counts_as_delivered() {
        let landed = ResponseEvent::new(ResponseEventKind::Delivery, 10, "o2-engine", "sent")
            .at_rung(0)
            .in_run(1)
            .delivered_to("ana@o2.ai", Channel::Email, true);
        assert!(landed.is_delivery_of(1, 0, "ana@o2.ai", Channel::Email));

        // Same person, same rung, different channel or run — all misses.
        assert!(!landed.is_delivery_of(1, 0, "ana@o2.ai", Channel::Webhook));
        assert!(!landed.is_delivery_of(2, 0, "ana@o2.ai", Channel::Email));
        assert!(!landed.is_delivery_of(1, 300, "ana@o2.ai", Channel::Email));
        assert!(!landed.is_delivery_of(1, 0, "bo@o2.ai", Channel::Email));

        let failed = ResponseEvent::new(ResponseEventKind::Delivery, 10, "o2-engine", "smtp down")
            .at_rung(0)
            .in_run(1)
            .delivered_to("ana@o2.ai", Channel::Email, false);
        assert!(
            !failed.is_delivery_of(1, 0, "ana@o2.ai", Channel::Email),
            "a failure must be retried, not deduped away"
        );
    }

    /// The one fact the ladder cannot get from the per-recipient rows: this
    /// rung had real people on it and reached none of them. A rung that resolved
    /// to nobody is not marked — that rung IS spent, and marking it would
    /// re-send a page to no one for as long as the retry budget lasts.
    #[test]
    fn test_only_a_rung_the_transport_lost_reads_as_unsent() {
        let lost = ResponseEvent::new(
            ResponseEventKind::Page,
            10,
            "o2-engine",
            "could not reach ana@o2.ai",
        )
        .at_rung(5)
        .in_run(2)
        .reached_nobody();
        assert!(lost.is_unreached_rung(2));
        assert!(
            !lost.is_unreached_rung(3),
            "a previous run's lost rung says nothing about this one"
        );

        let nobody_matched = ResponseEvent::new(
            ResponseEventKind::Page,
            10,
            "o2-engine",
            "nobody matched on call now",
        )
        .at_rung(5)
        .in_run(2);
        assert!(!nobody_matched.is_unreached_rung(2));

        let paged = ResponseEvent::new(ResponseEventKind::Page, 10, "o2-engine", "paged ana@o2.ai")
            .at_rung(5)
            .in_run(2);
        assert!(!paged.is_unreached_rung(2));

        // A failed per-recipient row is not a rung: the rest of the rung may well have landed.
        let one_failure =
            ResponseEvent::new(ResponseEventKind::Delivery, 10, "o2-engine", "failed")
                .at_rung(5)
                .in_run(2)
                .delivered_to("ana@o2.ai", Channel::Email, false);
        assert!(!one_failure.is_unreached_rung(2));

        let back: ResponseEvent =
            serde_json::from_str(&serde_json::to_string(&lost).unwrap()).unwrap();
        assert!(back.is_unreached_rung(2), "and it survives storage");
    }

    #[test]
    fn test_a_delivery_round_trips_with_its_recipient_and_channel() {
        let d = ResponseEvent::new(ResponseEventKind::Delivery, 10, "o2-engine", "sent")
            .at_rung(0)
            .in_run(2)
            .delivered_to("ana@o2.ai", Channel::Email, true);
        let back: ResponseEvent =
            serde_json::from_str(&serde_json::to_string(&d).unwrap()).unwrap();
        assert_eq!(back, d);
        assert_eq!(back.channel, Some(Channel::Email));
        assert_eq!(back.delivered, Some(true));
    }

    #[test]
    fn reader_json_omits_manual_sender_and_internal_json_preserves_it() {
        let mut record = sample(None, None);
        record.requested_by = Some("manual-sender@oncall.test".to_string());

        let reader = serde_json::to_value(record.for_reader()).unwrap();
        assert!(reader.get("requested_by").is_none());
        assert_eq!(
            record.requested_by.as_deref(),
            Some("manual-sender@oncall.test")
        );

        let internal = serde_json::to_value(&record).unwrap();
        assert_eq!(internal["requested_by"], "manual-sender@oncall.test");
        assert_eq!(
            serde_json::from_value::<Response>(internal).unwrap(),
            record
        );
    }

    fn sample(acked_at: Option<i64>, closed_at: Option<i64>) -> Response {
        Response {
            id: "resp_1".into(),
            org_id: "default".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_ckt", 1),
            team_id: Some("team_1".into()),
            title: None,
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: None,
            priority: 2,
            responder_role: ResponderRole::Owner,
            origin_response_id: None,
            state: ResponseState::Triggered,
            opened_at: 1_000,
            acked_by: acked_at.map(|_| "ana@o2.ai".to_string()),
            acked_at,
            closed_at,
            incident_id: None,
            exhausted_at: None,
            requested_by: None,
            updated_at: 1_000,
        }
    }

    /// The bug this pins: one predicate served both the engine ("keep
    /// climbing?") and the list ("still mine to close?"). Acknowledged answers
    /// no to the first and yes to the second, so it vanished from the product.
    #[test]
    fn test_acknowledged_stops_the_ladder_but_stays_open() {
        assert!(!ResponseState::Acknowledged.is_escalating());
        assert!(ResponseState::Acknowledged.is_unresolved());

        // Only resolving actually closes it.
        assert!(!ResponseState::Resolved.is_unresolved());
        for s in [ResponseState::Triggered, ResponseState::Triaged] {
            assert!(s.is_escalating() && s.is_unresolved());
        }
    }

    #[test]
    fn test_snooze_is_time_bounded_and_not_an_ack() {
        let mut r = sample(None, None);
        r.snoozed_until = Some(2_000);
        assert!(r.is_snoozed(1_999));
        assert!(!r.is_snoozed(2_000), "the snooze is over at its instant");
        assert!(r.acked_by.is_none(), "snoozing claims nothing");
        assert!(r.state.is_unresolved());

        let never = sample(None, None);
        assert!(!never.is_snoozed(i64::MAX));
    }

    /// A pause must delay the ladder, not compress it: without moving the
    /// anchor, a 30-minute snooze would come back and fire every rung whose
    /// delay had passed, all at once.
    #[test]
    fn test_snoozing_moves_the_ladder_clock_but_not_the_open_time() {
        let mut r = sample(None, None);
        assert_eq!(r.ladder_start(), r.opened_at, "defaults to the open time");

        let opened = r.opened_at;
        r.ladder_anchor = Some(opened + 1_800);
        assert_eq!(r.ladder_start(), opened + 1_800);
        assert_eq!(
            r.opened_at, opened,
            "time-to-resolve still measures reality"
        );
    }

    /// The bug this pins: handing a page to another team moved the team but
    /// left the ladder where it was, so the first tick found every rung already
    /// sent and dropped the job — the receiving team was never paged.
    #[test]
    fn test_a_handoff_restarts_the_ladder_for_the_receiving_team() {
        let mut r = sample(Some(1_100), None);
        r.state = ResponseState::Acknowledged;
        r.ladder_anchor = Some(1_050);

        let moved = r.handed_over(Some("team_2"), 9_000);
        assert_eq!(moved.team_id.as_deref(), Some("team_2"));
        assert_eq!(
            moved.state,
            ResponseState::Triggered,
            "the page is open again"
        );
        assert_eq!(
            moved.acked_by, None,
            "the ack belonged to whoever gave it away"
        );
        assert_eq!(moved.acked_at, None);
        assert_eq!(
            moved.ladder_start(),
            9_000,
            "the new team's clock starts now"
        );
        assert_eq!(
            moved.current_run(),
            2,
            "a fresh run, so the ledger is empty"
        );
        assert_eq!(
            moved.opened_at, r.opened_at,
            "time-to-resolve still measures reality"
        );
    }

    /// Handing a page to a PERSON works the same way: the recipient is paged and
    /// keeps being chased if they never answer. Acknowledging on their behalf is
    /// how a handoff becomes nobody's problem.
    #[test]
    fn test_handing_to_a_person_keeps_the_page_chaseable_on_the_same_team() {
        let r = sample(None, None);
        let moved = r.handed_over(None, 9_000);

        assert_eq!(moved.team_id, r.team_id, "same team, new owner");
        assert_eq!(moved.state, ResponseState::Triggered);
        assert!(
            moved.acked_by.is_none(),
            "nobody is acknowledged on their behalf"
        );
        assert!(
            moved.state.is_escalating(),
            "an unanswered handoff must keep climbing"
        );
        assert_eq!(moved.current_run(), 2);
    }

    /// The bug: there is no `Exhausted` state, so a spent ladder keeps
    /// `Triggered` and every screen reading the state said "escalating" beside
    /// a timeline that said the ladder had run out.
    #[test]
    fn test_a_spent_ladder_is_not_escalating_even_though_its_state_says_triggered() {
        let mut r = sample(None, None);
        r.state = ResponseState::Triggered;
        assert!(r.is_escalating(), "a live ladder climbs");

        r.exhausted_at = Some(9_000);
        assert!(
            r.state.is_escalating(),
            "the STATE still says triggered — that is the whole trap",
        );
        assert!(!r.is_escalating(), "the RECORD knows better");
        assert!(r.is_exhausted());
        assert!(r.state.is_unresolved(), "still somebody's problem");
    }

    /// Exhaustion is a property of the ladder, not of the human. Somebody
    /// finding a spent page an hour later and taking it is the ordinary case,
    /// and a lifecycle state would have made it inexpressible.
    #[test]
    fn test_an_exhausted_page_can_still_be_acknowledged() {
        let mut r = sample(None, None);
        r.exhausted_at = Some(9_000);
        r.state = ResponseState::Acknowledged;
        assert!(!r.is_escalating());
        assert!(
            r.is_exhausted(),
            "acknowledged late is still a page nobody answered in time"
        );
    }

    /// A repeat pass has rungs left to climb. Carrying the previous run's
    /// exhaustion would report the fresh ladder as spent before it paged
    /// anybody, and stop the mid-rung guard letting it dispatch at all.
    #[test]
    fn test_a_new_run_clears_the_previous_run_s_exhaustion() {
        let mut r = sample(None, None);
        r.exhausted_at = Some(9_000);
        let next = r.handed_over(None, 20_000);
        assert_eq!(next.exhausted_at, None);
        assert!(next.is_escalating());
    }

    #[test]
    fn test_a_handoff_does_not_inherit_the_previous_owner_s_snooze() {
        let mut r = sample(None, None);
        r.snoozed_until = Some(50_000);
        let moved = r.handed_over(None, 9_000);
        assert!(!moved.is_snoozed(9_001));
        assert_eq!(moved.snoozed_until, None);
    }

    /// The bug this pins: `minutes` comes off a request body and was multiplied
    /// out unchecked. `{"minutes": 999999999999}` panicked the handler, and in a
    /// release build would have wrapped instead — silencing a live page until an
    /// instant in the past or 150 000 years away.
    #[test]
    fn test_a_snooze_cannot_run_off_the_end_of_the_clock() {
        for absurd in [999_999_999_999, i64::MAX, i64::MIN, i64::MAX / 2] {
            assert_eq!(
                snooze_until(1_700_000_000_000_000, absurd),
                None,
                "{absurd} minutes must be refused, not wrapped"
            );
        }
        // Even in range, the addition itself must not be able to wrap.
        assert_eq!(snooze_until(i64::MAX, 1), None);
    }

    /// A snooze is "I know, stop shouting", not "goodbye". It has to expire
    /// inside the shift of whoever set it, because it claims nothing and the
    /// record stays open and unowned throughout.
    #[test]
    fn test_a_snooze_is_bounded_to_a_day_and_must_be_positive() {
        assert_eq!(
            snooze_until(1_000, 0),
            None,
            "a zero-minute snooze is not one"
        );
        assert_eq!(snooze_until(1_000, -5), None);
        assert_eq!(snooze_until(1_000, MAX_SNOOZE_MINUTES + 1), None);

        assert_eq!(snooze_until(1_000, 1), Some(1_000 + 60_000_000));
        assert_eq!(snooze_until(1_000, 5), Some(1_000 + 300_000_000));
        assert!(snooze_until(1_000, MAX_SNOOZE_MINUTES).is_some());
    }

    mod snooze_anchor {
        use super::*;

        const MIN: i64 = 60 * 1_000_000;

        /// The first snooze on a fresh record: the clock moves by exactly the
        /// pause, so a rung due at +10m becomes due 10m after the quiet ends.
        #[test]
        fn test_a_first_snooze_moves_the_clock_by_its_own_length() {
            let anchor = snoozed_ladder_anchor(None, 0, None, MIN, 61 * MIN);
            assert_eq!(anchor, 60 * MIN);
        }

        /// The defect. Pressing snooze again during a snooze added the whole
        /// second duration to an already-pushed clock, so the record reported
        /// itself awake at 62m and stayed silent until 130m.
        #[test]
        fn test_a_second_snooze_does_not_add_to_the_quiet_it_overlaps() {
            let first = snoozed_ladder_anchor(None, 0, None, MIN, 61 * MIN);
            let second = snoozed_ladder_anchor(Some(first), 0, Some(61 * MIN), 2 * MIN, 62 * MIN);

            assert_eq!(
                second,
                61 * MIN,
                "the clock reaches exactly as far as the quiet does, not 120m",
            );
            // The property that matters: when the record reads as awake, the ladder is awake too.
            let quiet_ends = 62 * MIN;
            assert!(
                second <= quiet_ends,
                "a record that is no longer snoozed must not still be waiting on its own clock",
            );
        }

        /// Snoozing again *after* the first has lapsed is two separate pauses
        /// and does add up — the overlap is what must not.
        #[test]
        fn test_consecutive_snoozes_do_accumulate() {
            let first = snoozed_ladder_anchor(None, 0, None, MIN, 61 * MIN);
            let second = snoozed_ladder_anchor(Some(first), 0, Some(61 * MIN), 90 * MIN, 150 * MIN);
            assert_eq!(second, 60 * MIN + 60 * MIN);
        }

        /// Shortening must not drag a rung in front of the moment the ladder
        /// already promised it.
        #[test]
        fn test_shortening_a_snooze_never_moves_the_clock_backwards() {
            let long = snoozed_ladder_anchor(None, 0, None, 0, 120 * MIN);
            let shortened = snoozed_ladder_anchor(Some(long), 0, Some(120 * MIN), MIN, 5 * MIN);
            assert_eq!(shortened, long);
        }

        /// `escalate_now` cancels a snooze by calling with `from == until`.
        /// That has to leave the clock alone.
        #[test]
        fn test_cancelling_is_a_no_op_on_the_clock() {
            let snoozed = snoozed_ladder_anchor(None, 0, None, 0, 60 * MIN);
            let cancelled =
                snoozed_ladder_anchor(Some(snoozed), 0, Some(60 * MIN), 10 * MIN, 10 * MIN);
            assert_eq!(cancelled, snoozed);
        }

        /// A record snoozed before its ladder ever had an anchor measures from
        /// when it opened.
        #[test]
        fn test_an_unanchored_record_measures_from_when_it_opened() {
            assert_eq!(
                snoozed_ladder_anchor(None, 7 * MIN, None, 8 * MIN, 18 * MIN),
                17 * MIN
            );
        }

        /// Ending a snooze early gives back the unused quiet, so the rungs keep their gaps from
        /// where the ladder paused instead of waiting out the rest of the snooze.
        #[test]
        fn test_unsnoozing_leaves_the_clock_where_a_snooze_that_short_would() {
            let snoozed = snoozed_ladder_anchor(None, 0, None, MIN, 61 * MIN);
            assert_eq!(
                unsnoozed_ladder_anchor(Some(snoozed), 0, Some(61 * MIN), 3 * MIN),
                snoozed_ladder_anchor(None, 0, None, MIN, 3 * MIN),
            );
        }

        /// A snooze that has already lapsed has no quiet left to give back.
        #[test]
        fn test_unsnoozing_a_lapsed_snooze_leaves_the_clock() {
            let snoozed = snoozed_ladder_anchor(None, 0, None, MIN, 61 * MIN);
            assert_eq!(
                unsnoozed_ladder_anchor(Some(snoozed), 0, Some(61 * MIN), 90 * MIN),
                snoozed
            );
        }
    }

    #[test]
    fn test_runs_count_up_from_the_first_one() {
        assert_eq!(next_ladder_run(None), 2, "no run recorded means the first");
        assert_eq!(next_ladder_run(Some(FIRST_LADDER_RUN)), 2);
        assert_eq!(next_ladder_run(Some(7)), 8);
        assert_eq!(sample(None, None).current_run(), FIRST_LADDER_RUN);
    }

    #[test]
    fn test_durations_are_none_until_the_event_happens() {
        let open = sample(None, None);
        assert_eq!(open.time_to_ack(), None);
        assert_eq!(open.time_to_resolve(), None);

        let done = sample(Some(1_300), Some(2_500));
        assert_eq!(done.time_to_ack(), Some(300));
        assert_eq!(done.time_to_resolve(), Some(1_500));
    }

    /// A record without an incident is the common case, so `incident_id` must
    /// be absent from the payload rather than serialised as null.
    #[test]
    fn test_incident_id_is_absent_when_there_is_no_incident() {
        let r = sample(None, None);
        let json = serde_json::to_string(&r).unwrap();
        assert!(!json.contains("incident_id"));
        let back: Response = serde_json::from_str(&json).unwrap();
        assert_eq!(back, r);
    }

    #[test]
    fn test_record_round_trips_with_an_incident_attached() {
        let mut r = sample(Some(1_100), None);
        r.incident_id = Some("inc_9".into());
        let back: Response = serde_json::from_str(&serde_json::to_string(&r).unwrap()).unwrap();
        assert_eq!(back, r);
        assert_eq!(back.incident_id.as_deref(), Some("inc_9"));
    }

    // ── Ordered recovery (00-simplified-flow §4) ────────────────────────────

    fn impacted(id: &str, state: ResponseState) -> Response {
        Response {
            id: id.into(),
            responder_role: ResponderRole::Impacted,
            origin_response_id: Some("resp_1".into()),
            state,
            closed_at: state.is_terminal().then_some(2_000),
            ..sample(None, None)
        }
    }

    /// The bug this pins, in the design's own example: Postgres recovers, the
    /// engine closes payment-gateway's record on their behalf, and the writes
    /// buffered during the outage are never replayed. §4: "each impacted team
    /// confirms its own recovery."
    #[test]
    fn test_an_upstream_recovery_does_not_close_a_dependents_record() {
        let dependents = [
            impacted("payment_gateway", ResponseState::Acknowledged),
            impacted("order_service", ResponseState::Triggered),
        ];
        assert_eq!(
            upstream_recovery(&dependents),
            UpstreamRecovery::AwaitDependents {
                outstanding: vec!["payment_gateway".into(), "order_service".into()],
            }
        );
    }

    /// Nothing depended on it, so there is nobody to wait for — the ordinary
    /// alert, and it must close exactly as it always has.
    #[test]
    fn test_a_firing_nothing_depended_on_still_closes_on_recovery() {
        assert_eq!(upstream_recovery(&[]), UpstreamRecovery::CloseOwner);
    }

    /// §4's ordering, walked to its end: the incident closes on the slowest
    /// dependent, so the owner's record closes only once every one of them has
    /// confirmed.
    #[test]
    fn test_the_owner_closes_only_once_the_slowest_dependent_has_confirmed() {
        let all_clear = [
            impacted("auth_service", ResponseState::Resolved),
            impacted("payment_gateway", ResponseState::Resolved),
        ];
        assert_eq!(upstream_recovery(&all_clear), UpstreamRecovery::CloseOwner);

        // And the step before: inventory is still being reconciled.
        let mut one_left = all_clear.to_vec();
        one_left.push(impacted("order_service", ResponseState::Acknowledged));
        assert!(matches!(
            upstream_recovery(&one_left),
            UpstreamRecovery::AwaitDependents { .. }
        ));
    }

    /// A confirmation is read against the siblings as they were *before* it
    /// landed, so the confirming record itself never counts against itself.
    #[test]
    fn test_a_confirmation_discounts_the_record_that_is_confirming() {
        let before = [
            impacted("auth_service", ResponseState::Resolved),
            impacted("order_service", ResponseState::Acknowledged),
        ];
        assert!(
            dependents_all_clear(&before, "order_service"),
            "the last dependent confirming closes the incident"
        );
        assert!(
            !dependents_all_clear(&before, "auth_service"),
            "order_service has not confirmed yet"
        );
        assert!(dependents_all_clear(&[], "anything"));
    }

    // ── The team channel's copy of the record (Change 1) ────────────────────

    const URL: &str = "https://o2.example/web/oncall/responses/resp_1?org_identifier=default";

    fn record(state: ResponseState) -> Response {
        Response {
            title: Some("Checkout error rate".into()),
            state,
            ..sample(None, None)
        }
    }

    /// One message for the whole life of a record. The key is what makes that
    /// true, so it is pinned: no rung in it, no ladder run in it.
    #[test]
    fn test_the_dedup_key_is_the_record_and_nothing_else() {
        let paged = channel_post(
            &record(ResponseState::Triggered),
            "Platform",
            ChannelPostStage::Paged,
            None,
            URL,
        );
        let mut acked = record(ResponseState::Acknowledged);
        acked.acked_by = Some("ana@o2.ai".into());
        acked.ladder_run = Some(4);
        acked.team_id = Some("another_team".into());
        let acked = channel_post(
            &acked,
            "Platform",
            ChannelPostStage::Acknowledged,
            None,
            URL,
        );

        assert_eq!(paged.key, acked.key, "one message, edited, for one record");
        assert_eq!(paged.key, "o2-oncall-response:resp_1");
        assert!(!paged.key.contains("run") && !paged.key.contains('/'));
    }

    /// The three things the room is told, in order, and the one thing it is
    /// not: a `Triaged` record is the agent still thinking, which is not news.
    #[test]
    fn test_the_room_hears_paged_acknowledged_and_resolved_and_nothing_else() {
        assert_eq!(
            ChannelPostStage::of(ResponseState::Triggered),
            Some(ChannelPostStage::Paged)
        );
        assert_eq!(
            ChannelPostStage::of(ResponseState::Acknowledged),
            Some(ChannelPostStage::Acknowledged)
        );
        assert_eq!(
            ChannelPostStage::of(ResponseState::Resolved),
            Some(ChannelPostStage::Resolved)
        );
        assert_eq!(ChannelPostStage::of(ResponseState::Triaged), None);
    }

    /// RO-5: a pass renders the page's current stage; a stage the page moved past is not posted.
    #[test]
    fn test_the_current_stage_and_whether_a_requested_stage_is_behind_it() {
        use ChannelPostStage::{Acknowledged as A, Paged as P, Resolved as R};
        use ResponseState::{Acknowledged, Resolved, Triaged, Triggered};
        // (page state, its current stage, which of P, A, R are behind it)
        let table = [
            (Triggered, P, [false, false, false]),
            (Triaged, P, [false, false, false]),
            (Acknowledged, A, [true, false, false]),
            (Resolved, R, [true, true, false]),
        ];
        for (state, current, behind) in table {
            assert_eq!(ChannelPostStage::current(state), current, "{state:?}");
            for (requested, want) in [P, A, R].into_iter().zip(behind) {
                assert_eq!(
                    requested.is_behind(state),
                    want,
                    "{requested} on a {state:?} page"
                );
            }
        }
    }

    /// The whole point of the change: the room learns what fired and who has
    /// it, not that one named person is being woken.
    #[test]
    fn test_the_post_is_about_the_record_not_about_the_person_being_woken() {
        let paged = channel_post(
            &record(ResponseState::Triggered),
            "Platform",
            ChannelPostStage::Paged,
            None,
            URL,
        );
        assert!(
            paged.title.contains("Checkout error rate"),
            "{}",
            paged.title
        );
        assert!(paged.title.contains("Platform"));
        assert!(paged.body.contains("has been paged"), "{}", paged.body);
        assert!(
            !paged.body.contains("Acknowledge:"),
            "an ack link belongs to a person, not to a room"
        );
        assert!(
            paged.body.contains(URL),
            "the room can read the whole thing"
        );
        for (contact, title, body) in [
            (
                PageContact::Paged,
                "[paged] ",
                "Platform has been paged for ",
            ),
            (
                PageContact::Emailed,
                "[emailed] ",
                "Platform has been emailed about ",
            ),
            (
                PageContact::Notified,
                "[notified] ",
                "Platform has been notified about ",
            ),
            (
                PageContact::NoSteps,
                "[not notified] ",
                "Not notified about ",
            ),
        ] {
            let post = channel_post(
                &record(ResponseState::Triggered),
                "Platform",
                ChannelPostStage::Paged,
                Some(contact),
                URL,
            );
            assert!(post.title.starts_with(title), "{}", post.title);
            assert!(post.body.starts_with(body), "{}", post.body);
        }
    }

    /// The record carries no rows or values, so the alert's detail is linked
    /// rather than copied — a link cannot go stale.
    #[test]
    fn test_the_post_links_the_record_rather_than_copying_the_alert() {
        let post = channel_post(
            &record(ResponseState::Triggered),
            "Platform",
            ChannelPostStage::Paged,
            None,
            URL,
        );
        assert_eq!(post.url, URL);
        assert_eq!(post.body.matches(URL).count(), 1, "linked once, not pasted");
    }

    /// A resolution with no cause beside it teaches the next firing nothing,
    /// so the line is written either way rather than quietly omitted.
    #[test]
    fn test_the_resolution_carries_its_cause_or_says_it_has_none() {
        let mut resolved = record(ResponseState::Resolved);
        resolved.cause = Some(ResolutionCause::ConfigChangeOrDeploy);
        resolved.cause_note = Some("rolled back deploy 4821".into());
        let with = channel_post(&resolved, "Platform", ChannelPostStage::Resolved, None, URL);
        assert!(
            with.body.contains("Cause: config_change_or_deploy"),
            "{}",
            with.body
        );
        assert!(with.body.contains("rolled back deploy 4821"));

        let without = channel_post(
            &record(ResponseState::Resolved),
            "Platform",
            ChannelPostStage::Resolved,
            None,
            URL,
        );
        assert!(
            without.body.contains("Cause: not recorded"),
            "{}",
            without.body
        );
    }

    /// An impacted team's room is told it is a liaison seat. Reading "you have
    /// been paged" and going looking for a fix is the failure this prevents.
    #[test]
    fn test_an_impacted_record_says_so_in_the_room() {
        let mut impacted = record(ResponseState::Triggered);
        impacted.responder_role = ResponderRole::Impacted;
        let post = channel_post(&impacted, "Payments", ChannelPostStage::Paged, None, URL);
        assert!(
            post.body.contains("impacted rather than the owner"),
            "{}",
            post.body
        );
        assert!(post.body.contains("another team is fixing the cause"));
    }

    /// The rule that keeps one record to one message: the first post always
    /// goes, a later stage edits where it can, and where it cannot the room
    /// hears nothing rather than the same story three times.
    #[test]
    fn test_a_progressing_record_edits_its_post_and_never_repeats_it() {
        assert_eq!(channel_post_action(false, true), ChannelPostAction::Post);
        assert_eq!(
            channel_post_action(false, false),
            ChannelPostAction::Post,
            "a first post is not a re-post, whatever the transport can do"
        );
        assert_eq!(channel_post_action(true, true), ChannelPostAction::Edit);
        assert_eq!(
            channel_post_action(true, false),
            ChannelPostAction::Skip,
            "not spamming beats not updating"
        );
    }

    /// The gate is `updates_in_place`. Wiring it to anything else would let a
    /// channel that cannot revise a message post a second one.
    #[test]
    fn test_the_edit_gate_is_the_channels_own_answer() {
        for fixed in [Channel::Email, Channel::Webhook] {
            assert_eq!(
                channel_post_action(true, super::super::agent::updates_in_place(fixed)),
                ChannelPostAction::Skip,
                "{fixed}"
            );
        }
    }

    // ── Flap dampening (G16) ─────────────────────────────────────────────────

    const WINDOW: i64 = DEFAULT_FLAP_DAMPENING_SECS * 1_000_000;

    fn closed_at(at: i64) -> Response {
        Response {
            state: ResponseState::Resolved,
            ..sample(None, Some(at))
        }
    }

    /// The test that matters. An alert that fires, clears, fires, clears on a
    /// one-minute frequency pages once, not once per flap, and every suppressed
    /// re-fire is attributed to the record the responder was woken for.
    #[test]
    fn test_a_flapping_alert_produces_one_page_cycle_not_n() {
        let minute = 60 * 1_000_000;
        // t=0 fires. Nothing has ever fired for this source.
        assert_eq!(page_decision(None, 0, WINDOW), PageDecision::Page);
        // t=60s recovers: the record closes, exactly as it does today.
        let record = closed_at(minute);

        let mut pages = 0;
        let mut flaps = 0;
        // Four more fire/clear cycles, one a minute, over the window.
        for cycle in 2..=5 {
            let firing_at = cycle * minute;
            match page_decision(Some(&record), firing_at, WINDOW) {
                PageDecision::Page => pages += 1,
                PageDecision::Flap { response_id, .. } => {
                    flaps += 1;
                    assert_eq!(response_id, "resp_1", "the flap lands on the paged record");
                }
                PageDecision::AlreadyOpen => unreachable!("the record closed"),
            }
        }
        assert_eq!(pages, 0, "one page cycle for the whole flap, not four more");
        assert_eq!(flaps, 4, "and each flap is still on the record");
    }

    /// The other half: a recovery that holds is a recovery. Dampening lives
    /// entirely on the firing side, so `closed_at` being set is proof the record
    /// closed when the condition cleared — no state leaves a page stuck open.
    #[test]
    fn test_a_recovery_that_holds_closes_promptly_and_the_next_firing_pages() {
        let record = closed_at(1_000);
        assert!(
            record.state.is_terminal(),
            "recovery closed it, unconditionally"
        );
        assert_eq!(record.closed_at, Some(1_000));
        // A firing after the window is a new incident with its own record: the history stays true.
        assert_eq!(
            page_decision(Some(&record), 1_000 + WINDOW, WINDOW),
            PageDecision::Page,
            "exactly at the window the suppression is over"
        );
        assert_eq!(
            page_decision(Some(&record), 1_000 + WINDOW + 1, WINDOW),
            PageDecision::Page
        );
    }

    /// A storm never goes permanently silent: the window runs from the close,
    /// not from the last flap, so a condition that flaps for hours pages once
    /// per window instead of once per evaluation.
    #[test]
    fn test_dampening_is_bounded_and_never_becomes_permanent_silence() {
        let record = closed_at(0);
        assert!(matches!(
            page_decision(Some(&record), WINDOW - 1, WINDOW),
            PageDecision::Flap { .. }
        ));
        // Six hours of flapping later, the same closed record no longer suppresses anything.
        assert_eq!(
            page_decision(Some(&record), 6 * 60 * 60 * 1_000_000, WINDOW),
            PageDecision::Page
        );
    }

    /// The pre-existing rule is unchanged: a still-open record IS this firing.
    /// Dampening is only ever asked about after that has been answered.
    #[test]
    fn test_an_open_record_still_wins_over_dampening() {
        for state in [
            ResponseState::Triggered,
            ResponseState::Triaged,
            ResponseState::Acknowledged,
        ] {
            let open = Response {
                state,
                ..sample(None, None)
            };
            assert_eq!(
                page_decision(Some(&open), 10_000_000, WINDOW),
                PageDecision::AlreadyOpen,
                "{state:?}"
            );
        }
    }

    /// A torn row — closed, but with a state a racing writer put back — must not
    /// answer `AlreadyOpen`. It used to, and because nothing clears the state
    /// again that silenced the source's every later firing permanently.
    #[test]
    fn test_a_closed_record_never_reports_open_whatever_its_state() {
        for state in [
            ResponseState::Triggered,
            ResponseState::Triaged,
            ResponseState::Acknowledged,
        ] {
            let torn = Response {
                state,
                ..sample(None, Some(1_000))
            };
            assert_ne!(
                page_decision(Some(&torn), 1_000 + WINDOW + 1, WINDOW),
                PageDecision::AlreadyOpen,
                "{state:?} with closed_at set must not suppress the next firing"
            );
        }
    }

    /// Zero restores the previous behaviour exactly, which is the switch an
    /// operator who finds dampening eating pages reaches for.
    #[test]
    fn test_a_window_of_zero_or_less_turns_dampening_off() {
        let record = closed_at(1_000);
        for off in [0, -1, i64::MIN] {
            assert_eq!(page_decision(Some(&record), 1_001, off), PageDecision::Page);
        }
    }

    /// A clock that disagrees with itself must cost a duplicate page, never a
    /// suppressed one: a close stamped in the future does not suppress, and
    /// neither does a terminal row with no close instant at all.
    #[test]
    fn test_an_impossible_clock_pages_rather_than_suppresses() {
        assert_eq!(
            page_decision(Some(&closed_at(9_000)), 1_000, WINDOW),
            PageDecision::Page,
            "closed in the future"
        );
        let no_close = Response {
            state: ResponseState::Resolved,
            ..sample(None, None)
        };
        assert_eq!(
            page_decision(Some(&no_close), 1_000, WINDOW),
            PageDecision::Page
        );
    }

    /// The flap is carried with how long the recovery held, because "back in
    /// 40s" and "back in 4m" are different facts to whoever reads the record.
    #[test]
    fn test_the_flap_carries_how_long_the_recovery_held() {
        let record = closed_at(1_000_000);
        let PageDecision::Flap {
            recovered_for_micros,
            response_id,
        } = page_decision(Some(&record), 41_000_000, WINDOW)
        else {
            panic!("inside the window this is a flap");
        };
        assert_eq!(response_id, "resp_1");
        assert_eq!(recovered_for_micros, 40_000_000);
        assert!(flap_note(recovered_for_micros).contains("40s"));
        assert!(flap_note(recovered_for_micros).contains("dampened"));
    }

    /// The three ways blast radius finds nobody used to write nothing, so
    /// "nothing depends on this" and "blast radius is broken" looked identical.
    /// Each says which it was, and none reads as an error — finding nobody is a
    /// legitimate answer.
    #[test]
    fn test_each_reason_for_no_blast_radius_says_which_one_it_was() {
        let notes = [
            NoBlastRadius::NoServiceDimension.note(),
            NoBlastRadius::NoGraph.note(),
            NoBlastRadius::NothingCallsIt {
                service: "zxporter".into(),
            }
            .note(),
        ];
        assert!(notes[0].contains("no service"));
        assert!(notes[1].contains("service graph has no recent data"));
        assert!(notes[2].contains("zxporter"));

        let mut distinct = notes.to_vec();
        distinct.sort();
        distinct.dedup();
        assert_eq!(distinct.len(), 3, "each case reads differently: {notes:?}");
        for note in &notes {
            assert!(
                !note.to_lowercase().contains("error") && !note.to_lowercase().contains("failed"),
                "finding nobody is an answer, not a fault: {note}"
            );
        }
    }

    /// A3 Q3: an event without devices omits the key, and one written before the field decodes.
    #[test]
    fn test_devices_are_omitted_when_empty_and_default_when_absent() {
        let plain = ResponseEvent::new(ResponseEventKind::Delivery, 1, "o2-engine", "paged ana");
        let json = serde_json::to_string(&plain).unwrap();
        assert!(!json.contains("devices"), "{json}");
        assert_eq!(serde_json::from_str::<ResponseEvent>(&json).unwrap(), plain);

        let pushed = ResponseEvent {
            devices: vec![PushedDevice {
                registration_id: "d_1".into(),
                device_name: "Pixel 8".into(),
                status: "accepted".into(),
                sent_at: None,
            }],
            ..plain
        };
        let json = serde_json::to_string(&pushed).unwrap();
        assert_eq!(
            serde_json::from_str::<ResponseEvent>(&json).unwrap(),
            pushed
        );
    }
}
