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

#[cfg(feature = "enterprise")]
pub mod resource_extractor;
pub mod skip_list;

use regex::Regex;

/// The pattern the limiter matches a request path against, one per published spec path.
pub fn path_to_regex(path: &str) -> Regex {
    let re = Regex::new(r"\{[^}]+\}").unwrap();
    let replaced = re.replace_all(path, r"([^/]+)");
    Regex::new(&format!("^{replaced}$")).unwrap()
}
