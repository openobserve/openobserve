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

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HousekeepingKind {
    Delivery(String, i32),
    Notify(String, String),
    AiRetry(String),
    BriefSnapshot(String),
    TombstonePurge(String),
    RecoveryResync(String),
    Similarity(String),
    FingerprintBackfill(String),
    Fanout(String),
    GradeReconcile(String),
    ChatArchive(String),
    WorkflowRuns(String),
}

impl HousekeepingKind {
    pub fn parse(key: &str) -> Option<Self> {
        let (kind, args) = key.split_once(':')?;
        if args.is_empty() {
            return None;
        }
        match kind {
            "delivery" => {
                let (id, version) = pair(args)?;
                Some(Self::Delivery(id.to_owned(), version.parse().ok()?))
            }
            "notify" => {
                let (id, transition) = pair(args)?;
                Some(Self::Notify(id.to_owned(), transition.to_owned()))
            }
            "ai_retry" if !args.contains(':') => Some(Self::AiRetry(args.to_owned())),
            "brief_snapshot" if !args.contains(':') => Some(Self::BriefSnapshot(args.to_owned())),
            "tombstone_purge" => Some(Self::TombstonePurge(args.to_owned())),
            "recovery_resync" => Some(Self::RecoveryResync(args.to_owned())),
            "similarity" => Some(Self::Similarity(args.to_owned())),
            "fingerprint_backfill" => Some(Self::FingerprintBackfill(args.to_owned())),
            "fanout" => Some(Self::Fanout(args.to_owned())),
            "grade_reconcile" => Some(Self::GradeReconcile(args.to_owned())),
            "chat_archive" => Some(Self::ChatArchive(args.to_owned())),
            "workflow_runs" => Some(Self::WorkflowRuns(args.to_owned())),
            _ => None,
        }
    }

    pub fn key(&self) -> String {
        match self {
            Self::Delivery(id, version) => format!("delivery:{id}:{version}"),
            Self::Notify(id, transition) => format!("notify:{id}:{transition}"),
            Self::AiRetry(id) => format!("ai_retry:{id}"),
            Self::BriefSnapshot(id) => format!("brief_snapshot:{id}"),
            Self::TombstonePurge(org) => format!("tombstone_purge:{org}"),
            Self::RecoveryResync(org) => format!("recovery_resync:{org}"),
            Self::Similarity(id) => format!("similarity:{id}"),
            Self::FingerprintBackfill(org) => format!("fingerprint_backfill:{org}"),
            Self::Fanout(org) => format!("fanout:{org}"),
            Self::GradeReconcile(org) => format!("grade_reconcile:{org}"),
            Self::ChatArchive(org) => format!("chat_archive:{org}"),
            Self::WorkflowRuns(org) => format!("workflow_runs:{org}"),
        }
    }
}

fn pair(args: &str) -> Option<(&str, &str)> {
    let (first, second) = args.split_once(':')?;
    (!first.is_empty() && !second.is_empty() && !second.contains(':')).then_some((first, second))
}

#[cfg(test)]
mod tests {
    use super::HousekeepingKind;

    #[test]
    fn s38_housekeeping_keys_round_trip() {
        use HousekeepingKind::*;

        for (kind, key) in [
            (Delivery("review".into(), 3), "delivery:review:3"),
            (
                Notify("incident".into(), "transition".into()),
                "notify:incident:transition",
            ),
            (AiRetry("incident".into()), "ai_retry:incident"),
            (BriefSnapshot("incident".into()), "brief_snapshot:incident"),
            (TombstonePurge("org".into()), "tombstone_purge:org"),
            (RecoveryResync("org".into()), "recovery_resync:org"),
            (Similarity("incident".into()), "similarity:incident"),
            (Fanout("org".into()), "fanout:org"),
            (GradeReconcile("org".into()), "grade_reconcile:org"),
            (ChatArchive("org".into()), "chat_archive:org"),
            (WorkflowRuns("org".into()), "workflow_runs:org"),
            (
                FingerprintBackfill("org".into()),
                "fingerprint_backfill:org",
            ),
        ] {
            assert_eq!(kind.key(), key);
            assert_eq!(HousekeepingKind::parse(key), Some(kind));
        }
        for key in [
            "",
            "unknown:1",
            "notify::b",
            "notify:a:b:c",
            "delivery:a:x",
            "brief_snapshot:",
            "similarity",
            "similarity:",
            "fanout:",
            "grade_reconcile:",
        ] {
            assert_eq!(HousekeepingKind::parse(key), None, "{key}");
        }
    }
}
