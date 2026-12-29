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

//! Toolset tool-name globs, in the spelling the agent gives a toolset's tools.

/// `glob` with the agent's character rule for tool names, since a part's name went through it;
/// the agent replaces each UTF-16 code unit.
pub fn as_agent_tool_glob(glob: &str) -> String {
    glob.encode_utf16()
        .map(|unit| match u8::try_from(unit).map(char::from) {
            Ok(c) if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '*') => c,
            _ => '_',
        })
        .collect()
}

/// `*` is any run of characters, the rest literal, the whole name.
pub fn glob_matches(glob: &str, name: &str) -> bool {
    let parts: Vec<&str> = glob.split('*').collect();
    let [first, .., last] = parts.as_slice() else {
        return glob == name;
    };
    if !name.starts_with(first) || name.len() < first.len() + last.len() {
        return false;
    }
    let mut at = first.len();
    for middle in &parts[1..parts.len() - 1] {
        match name[at..].find(middle) {
            Some(found) => at += found + middle.len(),
            None => return false,
        }
    }
    name.len() - last.len() >= at && name.ends_with(last)
}

/// Whether any of `globs`, in the agent's spelling, matches the tool key `name`.
pub fn any_matches(globs: &[String], name: &str) -> bool {
    globs
        .iter()
        .any(|glob| glob_matches(&as_agent_tool_glob(glob), name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rule_s_wide_character_is_two_underscores_as_the_agent_writes_it() {
        assert_eq!(as_agent_tool_glob("a.é*😀_b-9"), "a__*___b-9");
    }

    #[test]
    fn globs_match_the_whole_name() {
        for (glob, name, want) in [
            ("*", "anything", true),
            ("query_*", "query_prometheus", true),
            ("*tempo*", "search_tempo_traces", true),
            ("get-entity-*", "get-entity-by-id", true),
            ("a*a", "a", false),
            ("query_*", "my_query_x", false),
            ("exact", "exact", true),
            ("exact", "exactly", false),
        ] {
            assert_eq!(glob_matches(glob, name), want, "{glob} {name}");
        }
    }

    #[test]
    fn a_saved_glob_matches_in_the_agent_s_spelling() {
        let globs = vec!["create.*".to_string(), "drop table".to_string()];
        assert!(any_matches(&globs, "create_issue"));
        assert!(any_matches(&globs, "drop_table"));
        assert!(!any_matches(&globs, "update_issue"));
        assert!(!any_matches(&[], "create_issue"));
    }
}
