// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Security case response targets: per-priority due times and the state a queue shows.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

const MICROS_PER_MINUTE: i64 = 60_000_000;

/// Minutes to acknowledge and to resolve a case of one priority; 0 turns that clock off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SlaTarget {
    pub ack_minutes: u32,
    pub resolve_minutes: u32,
}

/// Response targets of an org's security cases, on the wall clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct SlaTargets {
    pub p1: SlaTarget,
    pub p2: SlaTarget,
    pub p3: SlaTarget,
    pub p4: SlaTarget,
    /// Minutes before a due time from which a case counts as due soon.
    pub due_soon_minutes: u32,
}

impl SlaTargets {
    pub const DEFAULT_DUE_SOON_MINUTES: u32 = 60;
    pub const MAX_DUE_SOON_MINUTES: u32 = 24 * 60;
    pub const MAX_MINUTES: u32 = 90 * 24 * 60;

    /// The first target out of range, as a message for the caller.
    pub fn validate(&self) -> Result<(), String> {
        for (name, target) in [
            ("p1", self.p1),
            ("p2", self.p2),
            ("p3", self.p3),
            ("p4", self.p4),
        ] {
            if target.ack_minutes > Self::MAX_MINUTES || target.resolve_minutes > Self::MAX_MINUTES
            {
                return Err(format!(
                    "sla_targets.{name} must be at most {} minutes",
                    Self::MAX_MINUTES
                ));
            }
        }
        if !(1..=Self::MAX_DUE_SOON_MINUTES).contains(&self.due_soon_minutes) {
            return Err(format!(
                "sla_targets.due_soon_minutes must be between 1 and {}",
                Self::MAX_DUE_SOON_MINUTES
            ));
        }
        Ok(())
    }

    /// The target of a stored priority; an unprioritized case has none.
    pub fn target(&self, severity: &str) -> Option<SlaTarget> {
        match severity {
            "P1" => Some(self.p1),
            "P2" => Some(self.p2),
            "P3" => Some(self.p3),
            "P4" => Some(self.p4),
            _ => None,
        }
    }

    /// Due times (ack, resolve) of a case whose clocks started at `started_at`.
    pub fn due_times(&self, clocks: CaseClocks<'_>) -> (Option<i64>, Option<i64>) {
        let Some(target) = self.target(clocks.severity).filter(|_| !clocks.resolved) else {
            return (None, None);
        };
        let due = |minutes: u32| {
            (minutes > 0).then(|| clocks.started_at + i64::from(minutes) * MICROS_PER_MINUTE)
        };
        let ack = due(target.ack_minutes).filter(|_| !clocks.triaged);
        (ack, due(target.resolve_minutes))
    }

    pub fn due_soon_micros(&self) -> i64 {
        i64::from(self.due_soon_minutes) * MICROS_PER_MINUTE
    }
}

impl Default for SlaTargets {
    fn default() -> Self {
        const HOUR: u32 = 60;
        Self {
            p1: SlaTarget {
                ack_minutes: 15,
                resolve_minutes: 4 * HOUR,
            },
            p2: SlaTarget {
                ack_minutes: HOUR,
                resolve_minutes: 24 * HOUR,
            },
            p3: SlaTarget {
                ack_minutes: 4 * HOUR,
                resolve_minutes: 72 * HOUR,
            },
            p4: SlaTarget {
                ack_minutes: 24 * HOUR,
                resolve_minutes: 7 * 24 * HOUR,
            },
            due_soon_minutes: Self::DEFAULT_DUE_SOON_MINUTES,
        }
    }
}

/// What a case's due times depend on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaseClocks<'a> {
    pub severity: &'a str,
    /// Case creation, or the latest reopen.
    pub started_at: i64,
    /// A person already acted on it, so its acknowledgement is met.
    pub triaged: bool,
    pub resolved: bool,
}

/// Which clock a case's SLA state comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SlaClock {
    Ack,
    Resolve,
}

/// Where a case stands against its earliest running due time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SlaState {
    Breached,
    DueSoon,
    OnTrack,
}

impl SlaState {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim() {
            "breached" => Some(Self::Breached),
            "due_soon" => Some(Self::DueSoon),
            "on_track" => Some(Self::OnTrack),
            _ => None,
        }
    }
}

/// A case's running clocks as the queue shows them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CaseSla {
    pub state: SlaState,
    pub clock: SlaClock,
    /// The earliest running due time, in microseconds.
    pub due_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ack_due_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolve_due_at: Option<i64>,
}

impl CaseSla {
    /// The state of running clocks at `now`; `None` when no clock runs.
    pub fn of(
        ack_due_at: Option<i64>,
        resolve_due_at: Option<i64>,
        now: i64,
        soon: i64,
    ) -> Option<Self> {
        let (clock, due_at) = match (ack_due_at, resolve_due_at) {
            (Some(ack), Some(resolve)) if resolve < ack => (SlaClock::Resolve, resolve),
            (Some(ack), _) => (SlaClock::Ack, ack),
            (None, Some(resolve)) => (SlaClock::Resolve, resolve),
            (None, None) => return None,
        };
        let state = if due_at <= now {
            SlaState::Breached
        } else if due_at <= now + soon {
            SlaState::DueSoon
        } else {
            SlaState::OnTrack
        };
        Some(Self {
            state,
            clock,
            due_at,
            ack_due_at,
            resolve_due_at,
        })
    }
}

/// Open cases past or near a due time, per priority.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SlaStats {
    pub breached: u64,
    pub due_soon: u64,
    pub by_severity: BTreeMap<String, SlaSeverityStats>,
}

/// One priority's breaches and how soon the next one comes.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct SlaSeverityStats {
    pub breached: u64,
    pub due_soon: u64,
    /// Seconds until the earliest due time not yet passed; `None` when no clock runs.
    pub next_breach_seconds: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = MICROS_PER_MINUTE;

    fn clocks(severity: &str, started_at: i64) -> CaseClocks<'_> {
        CaseClocks {
            severity,
            started_at,
            triaged: false,
            resolved: false,
        }
    }

    #[test]
    fn a_new_case_is_due_by_its_priority_targets() {
        let targets = SlaTargets::default();
        assert_eq!(
            targets.due_times(clocks("P1", 1_000)),
            (Some(1_000 + 15 * MIN), Some(1_000 + 240 * MIN))
        );
        assert_eq!(
            targets.due_times(clocks("P4", 0)),
            (Some(24 * 60 * MIN), Some(7 * 24 * 60 * MIN))
        );
    }

    #[test]
    fn a_priority_change_keeps_the_clock_start() {
        let targets = SlaTargets::default();
        let p3 = targets.due_times(clocks("P3", 0));
        let p1 = targets.due_times(clocks("P1", 0));
        assert_eq!(p3, (Some(240 * MIN), Some(72 * 60 * MIN)));
        assert_eq!(p1, (Some(15 * MIN), Some(240 * MIN)));
    }

    #[test]
    fn a_met_ack_runs_no_ack_clock_and_a_close_runs_none() {
        let targets = SlaTargets::default();
        let triaged = CaseClocks {
            triaged: true,
            ..clocks("P2", 0)
        };
        assert_eq!(targets.due_times(triaged), (None, Some(24 * 60 * MIN)));
        let closed = CaseClocks {
            resolved: true,
            ..clocks("P2", 0)
        };
        assert_eq!(targets.due_times(closed), (None, None));
    }

    #[test]
    fn a_reopen_restarts_the_resolve_clock_from_the_reopen() {
        let targets = SlaTargets::default();
        let reopened_at = 10 * 60 * MIN;
        let reopened = CaseClocks {
            triaged: true,
            ..clocks("P1", reopened_at)
        };
        assert_eq!(
            targets.due_times(reopened),
            (None, Some(reopened_at + 240 * MIN))
        );
    }

    #[test]
    fn a_zero_target_and_an_unprioritized_case_run_no_clock() {
        let mut targets = SlaTargets::default();
        targets.p4.resolve_minutes = 0;
        assert_eq!(
            targets.due_times(clocks("P4", 0)),
            (Some(24 * 60 * MIN), None)
        );
        assert_eq!(targets.due_times(clocks("unknown", 0)), (None, None));
    }

    #[test]
    fn targets_out_of_range_are_refused() {
        assert!(SlaTargets::default().validate().is_ok());
        let mut long = SlaTargets::default();
        long.p2.resolve_minutes = SlaTargets::MAX_MINUTES + 1;
        assert!(long.validate().unwrap_err().contains("p2"));
        let no_lead = SlaTargets {
            due_soon_minutes: 0,
            ..Default::default()
        };
        assert!(no_lead.validate().is_err());
    }

    #[test]
    fn stored_targets_missing_a_field_take_its_default() {
        let stored: SlaTargets =
            serde_json::from_str(r#"{"p1":{"ack_minutes":5,"resolve_minutes":60}}"#).unwrap();
        assert_eq!(stored.p1.ack_minutes, 5);
        assert_eq!(stored.p2, SlaTargets::default().p2);
        assert_eq!(
            stored.due_soon_minutes,
            SlaTargets::DEFAULT_DUE_SOON_MINUTES
        );
    }

    #[test]
    fn the_state_comes_from_the_earliest_running_clock() {
        let soon = 60 * MIN;
        let sla = CaseSla::of(Some(100 * MIN), Some(50 * MIN), 0, soon).unwrap();
        assert_eq!(
            (sla.clock, sla.due_at, sla.state),
            (SlaClock::Resolve, 50 * MIN, SlaState::DueSoon)
        );
        let late = CaseSla::of(Some(10 * MIN), None, 10 * MIN, soon).unwrap();
        assert_eq!(
            (late.clock, late.state),
            (SlaClock::Ack, SlaState::Breached)
        );
        let calm = CaseSla::of(None, Some(500 * MIN), 0, soon).unwrap();
        assert_eq!(calm.state, SlaState::OnTrack);
        assert!(CaseSla::of(None, None, 0, soon).is_none());
    }
}
