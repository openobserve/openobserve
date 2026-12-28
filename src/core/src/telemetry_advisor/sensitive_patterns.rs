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

//! Sensitive-data patterns the Advisor matches sampled values against, kept apart from the
//! redaction library so each list can change on its own.

use std::sync::LazyLock;

use serde::Deserialize;

static PATTERNS: LazyLock<Vec<SensitivePattern>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("sensitive_patterns.json"))
        .expect("the compiled-in sensitive pattern list is valid JSON")
});

#[derive(Debug, Clone, Deserialize)]
pub struct SensitivePattern {
    pub name: String,
    pub regex: String,
}

/// Every regex compiles in vectorscan: none uses lookaround, a conditional or a back-reference.
pub fn sensitive_patterns() -> &'static [SensitivePattern] {
    &PATTERNS
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn test_sensitive_patterns_parse_with_unique_names() {
        let patterns = sensitive_patterns();
        assert_eq!(patterns.len(), 93);
        assert!(
            patterns
                .iter()
                .all(|p| !p.name.is_empty() && !p.regex.is_empty())
        );
        let names: HashSet<_> = patterns.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names.len(), patterns.len());
        assert!(names.contains("Email Address"));
        assert!(names.contains("Amazon Web Services Access Key"));
    }

    #[test]
    fn test_nano_address_pattern() {
        let p = sensitive_patterns()
            .iter()
            .find(|p| p.name == "Nano (XNO) Wallet Address")
            .expect("the Nano pattern is in the list");
        let re = regex::Regex::new(&p.regex).unwrap();
        let addr = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
        assert!(re.is_match(&format!("payout to {addr} sent")));
        assert!(re.is_match(&format!("xrb_{}", &addr[5..])));
        // one character short, a letter outside the alphabet, and a bad first character
        assert!(!re.is_match(&addr[..addr.len() - 1]));
        assert!(!re.is_match(&format!("{}l", &addr[..addr.len() - 1])));
        assert!(!re.is_match(&format!("nano_2{}", &addr[6..])));
    }

    #[test]
    fn test_nano_address_matches_one_pattern_only() {
        let addr = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
        let matching: Vec<_> = sensitive_patterns()
            .iter()
            .filter(|p| regex::Regex::new(&p.regex).unwrap().is_match(addr))
            .map(|p| p.name.as_str())
            .collect();
        assert_eq!(matching, ["Nano (XNO) Wallet Address"]);
        // `v` is not in the Nano alphabet, so no pattern takes it for a Nano address
        let not_nano = format!("{}v", &addr[..addr.len() - 1]);
        assert!(
            sensitive_patterns()
                .iter()
                .filter(|p| p.name.starts_with("Nano"))
                .all(|p| !regex::Regex::new(&p.regex).unwrap().is_match(&not_nano))
        );
    }

    #[test]
    fn test_sensitive_patterns_have_no_lookaround_or_backreference() {
        for p in sensitive_patterns() {
            let unsupported = ["(?=", "(?!", "(?<=", "(?<!", "(?("]
                .iter()
                .any(|t| p.regex.contains(t))
                || p.regex
                    .as_bytes()
                    .windows(2)
                    .any(|w| w[0] == b'\\' && w[1].is_ascii_digit() && w[1] != b'0');
            assert!(
                !unsupported,
                "{} uses lookaround or a back-reference",
                p.name
            );
        }
    }
}
