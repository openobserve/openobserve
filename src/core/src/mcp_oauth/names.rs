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

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

const MAX_CHARS: usize = 64;

/// The NFC form of an acceptable client name, or `None`.
pub fn check(raw: &str) -> Option<String> {
    let name: String = raw.trim().nfc().collect();
    let chars = name.chars().count();
    if chars == 0 || chars > MAX_CHARS || name.chars().any(is_hidden) {
        return None;
    }
    // Compatibility forms and accents fold away here only; the stored name keeps its NFC form.
    let folded: String = name
        .nfkd()
        .map(look_alike)
        .filter(|c| c.is_alphanumeric() && !is_combining_mark(*c))
        .flat_map(char::to_lowercase)
        .collect();
    (!folded.contains("openobserve") && folded != "o2").then_some(name)
}

/// The letters and digits of "openobserve" and "o2" for characters drawn like them.
fn look_alike(c: char) -> char {
    match c {
        '0' | '\u{D8}' | '\u{F8}' | '\u{39F}' | '\u{3BF}' | '\u{41E}' | '\u{43E}' | '\u{555}'
        | '\u{585}' | '\u{1D0F}' => 'o',
        '\u{3A1}' | '\u{3C1}' | '\u{420}' | '\u{440}' | '\u{1D18}' => 'p',
        '\u{395}' | '\u{3B5}' | '\u{415}' | '\u{435}' | '\u{1D07}' | '\u{212E}' => 'e',
        '\u{39D}' | '\u{578}' | '\u{274}' => 'n',
        '\u{392}' | '\u{412}' | '\u{42C}' | '\u{44C}' | '\u{299}' => 'b',
        '\u{405}' | '\u{455}' | '\u{A731}' => 's',
        '\u{433}' | '\u{280}' => 'r',
        '\u{3BD}' | '\u{474}' | '\u{475}' | '\u{1D20}' => 'v',
        '\u{1BB}' => '2',
        _ => c,
    }
}

/// Control and default-ignorable characters, which reorder or hide what a name shows; the emoji
/// selectors U+FE0E and U+FE0F stay allowed.
fn is_hidden(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{AD}'
                | '\u{34F}'
                | '\u{61C}'
                | '\u{115F}'..='\u{1160}'
                | '\u{17B4}'..='\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0D}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{FFF0}'..='\u{FFF8}'
                | '\u{1BCA0}'..='\u{1BCA3}'
                | '\u{1D173}'..='\u{1D17A}'
                | '\u{E0000}'..='\u{E0FFF}'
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
            ("Smile \u{263A}\u{FE0F}", Some("Smile \u{263A}\u{FE0F}")),
            (
                "\u{420}\u{43E}\u{441}\u{442}",
                Some("\u{420}\u{43E}\u{441}\u{442}"),
            ),
            ("\u{FF11}Password", Some("\u{FF11}Password")),
            ("\u{41E}\u{440}\u{435}nObserve", None),
            ("OPE\u{39D}OBSERVE", None),
            ("\u{FF2F}pen\u{FF2F}bserve", None),
            ("\u{D6}pen0bserve", None),
            ("ope\u{345}nobserve", None),
            ("O\u{2082}", None),
        ] {
            assert_eq!(check(raw).as_deref(), want, "{raw:?}");
        }
        for hidden in [
            '\u{AD}',
            '\u{34F}',
            '\u{115F}',
            '\u{1160}',
            '\u{17B4}',
            '\u{180B}',
            '\u{2028}',
            '\u{2029}',
            '\u{206F}',
            '\u{3164}',
            '\u{FE00}',
            '\u{FFA0}',
            '\u{E0041}',
        ] {
            assert_eq!(check(&format!("Claude{hidden} Code")), None, "{hidden:?}");
        }
    }
}
