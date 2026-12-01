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

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HousekeepingKind {
    Similarity,
    FingerprintBackfill,
    Notify,
}

impl HousekeepingKind {
    pub fn parse(key: &str) -> Option<(Self, &str)> {
        let (kind, args) = key.split_once(':')?;
        if args.is_empty() {
            return None;
        }
        let kind = match kind {
            "similarity" => Self::Similarity,
            "fingerprint_backfill" => Self::FingerprintBackfill,
            "notify" => Self::Notify,
            _ => return None,
        };
        Some((kind, args))
    }

    pub fn key(self, args: &str) -> String {
        match self {
            Self::Similarity => format!("similarity:{args}"),
            Self::FingerprintBackfill => format!("fingerprint_backfill:{args}"),
            Self::Notify => format!("notify:{args}"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::HousekeepingKind;

    #[test]
    fn s41_housekeeping_keys_round_trip() {
        for (kind, args, key) in [
            (
                HousekeepingKind::Similarity,
                "incident",
                "similarity:incident",
            ),
            (
                HousekeepingKind::FingerprintBackfill,
                "org",
                "fingerprint_backfill:org",
            ),
        ] {
            assert_eq!(kind.key(args), key);
            assert_eq!(HousekeepingKind::parse(key), Some((kind, args)));
        }
        assert_eq!(HousekeepingKind::parse("similarity"), None);
        assert_eq!(HousekeepingKind::parse("similarity:"), None);
        assert_eq!(HousekeepingKind::parse("unknown:org"), None);
    }
}
