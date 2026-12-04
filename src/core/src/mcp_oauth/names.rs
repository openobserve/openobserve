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

//! Client names (design E15): the consent screen shows them, so nothing may hide or impersonate.

use unicode_normalization::UnicodeNormalization;

const MAX_CHARS: usize = 64;

/// The NFC form of an acceptable client name, or `None`.
pub fn check(raw: &str) -> Option<String> {
    let name: String = raw.trim().nfc().collect();
    let chars = name.chars().count();
    if chars == 0 || chars > MAX_CHARS || name.chars().any(is_hidden) {
        return None;
    }
    let folded: String = name
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect();
    (!folded.contains("openobserve") && folded != "o2").then_some(name)
}

/// Control, bidi-override and zero-width characters, which reorder or hide what a name shows.
fn is_hidden(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}'
                | '\u{180E}'
                | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_name_rules() {
        let (max, long) = ("a".repeat(64), "a".repeat(65));
        for (raw, want) in [
            ("Claude Code", Some("Claude Code")),
            ("  Cursor  ", Some("Cursor")),
            ("Cafe\u{301}", Some("Caf\u{e9}")),
            (max.as_str(), Some(max.as_str())),
            ("", None),
            ("   ", None),
            (long.as_str(), None),
            ("OpenObserve", None),
            ("open observe helper", None),
            ("O2", None),
            ("o-2", None),
            ("Evil\u{202E}edoC", None),
            ("Zero\u{200B}Width", None),
            ("Bell\u{7}", None),
            ("Line\nBreak", None),
        ] {
            assert_eq!(check(raw).as_deref(), want, "{raw:?}");
        }
    }
}
