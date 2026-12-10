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

use infra::errors::{Error, ErrorCodes};

/// Child warnings (e.g. a failing query function) must reach the caller even when the child
/// is not partial.
pub fn merge_function_errors(acc: &mut Vec<String>, child: Vec<String>) {
    for err in child {
        if !acc.contains(&err) {
            acc.push(err);
        }
    }
}

pub fn server_internal_error(error: impl ToString) -> Error {
    Error::ErrorCode(ErrorCodes::ServerInternalError(error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_merge_function_errors_keeps_non_partial_child_error_once() {
        let msg = "Query function failed on 1 of 2 rows: boom".to_string();
        let mut acc = vec![];
        merge_function_errors(&mut acc, vec![msg.clone()]);
        merge_function_errors(&mut acc, vec![msg.clone(), "other".to_string()]);
        merge_function_errors(&mut acc, vec![]);
        assert_eq!(acc, vec![msg, "other".to_string()]);
    }

    #[test]
    fn test_server_internal_error_contains_message() {
        let err = server_internal_error("disk full");
        assert!(err.to_string().contains("disk full"));
    }
}
