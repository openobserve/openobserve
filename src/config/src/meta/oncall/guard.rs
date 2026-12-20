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

//! Where a client last saw a page, so a stale escalate or hand-off is refused instead of applied.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::response::Response;

/// The run and how many rungs it has paged, as the client last showed them.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EscalateSeen {
    pub ladder_run: i32,
    /// `fired.len()` from the page's escalation progress.
    pub fired: u32,
}

/// The run and the holder the client last showed; `acked_by` is null when nobody held the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct HandoffSeen {
    pub ladder_run: i32,
    #[serde(default)]
    pub acked_by: Option<String>,
}

/// The page moved since the client saw it; serializes as the 409 `page_moved` body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "error", rename = "page_moved")]
pub struct Moved<T> {
    pub seen: T,
    pub now: T,
}

/// Either action's refusal, so one error carries both.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum PageMoved {
    Escalate(Moved<EscalateSeen>),
    Handoff(Moved<HandoffSeen>),
}

/// Whether an escalate press still matches the page's run and paged-rung count. [pure]
pub fn escalate_guard(
    seen: &EscalateSeen,
    run: i32,
    fired: usize,
) -> Result<(), Moved<EscalateSeen>> {
    let now = EscalateSeen {
        ladder_run: run,
        fired: u32::try_from(fired).unwrap_or(u32::MAX),
    };
    if *seen == now {
        return Ok(());
    }
    Err(Moved { seen: *seen, now })
}

/// Whether a hand-off still matches the record's run and holder, holder case-insensitive. [pure]
pub fn handoff_guard(seen: &HandoffSeen, record: &Response) -> Result<(), Moved<HandoffSeen>> {
    handoff_guard_at(
        seen,
        HandoffSeen {
            ladder_run: record.current_run(),
            acked_by: record.acked_by.clone(),
        },
    )
}

/// [`handoff_guard`] against a position already read off the page. [pure]
pub fn handoff_guard_at(seen: &HandoffSeen, now: HandoffSeen) -> Result<(), Moved<HandoffSeen>> {
    let same_holder = match (&seen.acked_by, &now.acked_by) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
        (None, None) => true,
        (Some(_), None) | (None, Some(_)) => false,
    };
    if seen.ladder_run == now.ladder_run && same_holder {
        return Ok(());
    }
    Err(Moved {
        seen: seen.clone(),
        now,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(run: Option<i32>, acked_by: Option<&str>) -> Response {
        let mut r: Response = serde_json::from_value(serde_json::json!({
            "id": "r_1", "org_id": "o", "subject": {"subject_type": "alert", "source_id": "a", "firing": 1},
            "priority": 2, "state": "triggered", "opened_at": 0
        }))
        .unwrap();
        r.ladder_run = run;
        r.acked_by = acked_by.map(str::to_string);
        r
    }

    #[test]
    fn test_escalate_guard_refuses_a_moved_page() {
        let seen = EscalateSeen {
            ladder_run: 2,
            fired: 1,
        };
        let cases = [
            ("match", 2, 1, None),
            ("other run", 3, 1, Some((3, 1))),
            ("more fired", 2, 2, Some((2, 2))),
            ("fewer fired", 2, 0, Some((2, 0))),
        ];
        for (name, run, fired, moved) in cases {
            let want = moved.map(|(ladder_run, fired)| Moved {
                seen,
                now: EscalateSeen { ladder_run, fired },
            });
            assert_eq!(escalate_guard(&seen, run, fired).err(), want, "{name}");
        }
    }

    #[test]
    fn test_handoff_guard_refuses_a_moved_page() {
        let seen = |run: i32, holder: Option<&str>| HandoffSeen {
            ladder_run: run,
            acked_by: holder.map(str::to_string),
        };
        let cases = [
            (
                "match",
                seen(1, Some("ana@x.io")),
                None,
                Some("ana@x.io"),
                true,
            ),
            (
                "case-insensitive",
                seen(1, Some("Ana@X.io")),
                None,
                Some("ana@x.io"),
                true,
            ),
            ("null holder", seen(2, None), Some(2), None, true),
            (
                "holder changed",
                seen(1, Some("ana@x.io")),
                None,
                Some("bo@x.io"),
                false,
            ),
            (
                "holder released",
                seen(1, Some("ana@x.io")),
                None,
                None,
                false,
            ),
            ("run changed", seen(1, None), Some(2), None, false),
        ];
        for (name, seen, run, holder, ok) in cases {
            let r = record(run, holder);
            let got = handoff_guard(&seen, &r);
            match ok {
                true => assert_eq!(got, Ok(()), "{name}"),
                false => assert_eq!(
                    got.unwrap_err(),
                    Moved {
                        seen: seen.clone(),
                        now: HandoffSeen {
                            ladder_run: r.current_run(),
                            acked_by: r.acked_by.clone(),
                        },
                    },
                    "{name}"
                ),
            }
        }
    }

    #[test]
    fn test_moved_serializes_as_the_409_body() {
        let moved = PageMoved::Escalate(Moved {
            seen: EscalateSeen {
                ladder_run: 1,
                fired: 1,
            },
            now: EscalateSeen {
                ladder_run: 1,
                fired: 2,
            },
        });
        assert_eq!(
            serde_json::to_value(&moved).unwrap(),
            serde_json::json!({
                "error": "page_moved",
                "seen": {"ladder_run": 1, "fired": 1},
                "now": {"ladder_run": 1, "fired": 2},
            })
        );
        let moved = PageMoved::Handoff(Moved {
            seen: HandoffSeen {
                ladder_run: 1,
                acked_by: Some("ana@x.io".into()),
            },
            now: HandoffSeen {
                ladder_run: 2,
                acked_by: None,
            },
        });
        assert_eq!(
            serde_json::to_value(&moved).unwrap(),
            serde_json::json!({
                "error": "page_moved",
                "seen": {"ladder_run": 1, "acked_by": "ana@x.io"},
                "now": {"ladder_run": 2, "acked_by": null},
            })
        );
    }
}
