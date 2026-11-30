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

use datafusion::{
    arrow::{compute::can_cast_types, datatypes::DataType},
    common::{Result, plan_err},
};

/// Keeps each string argument's own type and converts any other to Utf8. Two array arguments
/// may then differ in string type, so each must be dispatched on its own `data_type()`.
pub fn coerce_string_params(
    name: &str,
    count: usize,
    arg_types: &[DataType],
) -> Result<Vec<DataType>> {
    if arg_types.len() != count {
        return plan_err!("{name} expects {count} arguments, got {}", arg_types.len());
    }
    arg_types
        .iter()
        .map(|data_type| match data_type {
            DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => Ok(data_type.clone()),
            _ if can_cast_types(data_type, &DataType::Utf8) => Ok(DataType::Utf8),
            _ => plan_err!("{name} cannot take an argument of type {data_type}"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coerce_string_params_keeps_each_string_type() {
        use DataType::*;
        let coerce = |types: &[DataType]| coerce_string_params("f", 2, types);
        assert_eq!(coerce(&[Utf8, Utf8View]).unwrap(), [Utf8, Utf8View]);
        assert_eq!(coerce(&[LargeUtf8, Null]).unwrap(), [LargeUtf8, Utf8]);
        assert_eq!(coerce(&[Int64, Utf8View]).unwrap(), [Utf8, Utf8View]);
        assert!(coerce(&[Utf8]).is_err());
    }
}
