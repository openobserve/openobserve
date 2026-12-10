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

use arrow::compute::can_cast_types;
use arrow_schema::DataType;
use datafusion::common::{Result, plan_err};

pub mod approx_topk;
pub mod approx_topk_distinct;
pub mod sequence;
pub mod summary_percentile;

pub static NUMERICS: &[DataType] = &[
    DataType::Int8,
    DataType::Int16,
    DataType::Int32,
    DataType::Int64,
    DataType::UInt8,
    DataType::UInt16,
    DataType::UInt32,
    DataType::UInt64,
    DataType::Float32,
    DataType::Float64,
];

/// Coerces `(string x string_args, k, [cap])`, keeping each string type so no column is cast.
pub(crate) fn coerce_topk_args(
    name: &str,
    string_args: usize,
    arg_types: &[DataType],
) -> Result<Vec<DataType>> {
    let arity_ok = arg_types.len() == string_args + 1 || arg_types.len() == string_args + 2;
    let coerced = arity_ok
        .then(|| {
            arg_types
                .iter()
                .enumerate()
                .map(|(i, data_type)| coerce_topk_arg(i < string_args, data_type))
                .collect::<Option<Vec<_>>>()
        })
        .flatten();

    match coerced {
        Some(types) => Ok(types),
        // The UI's function-argument hint matches this text.
        None => plan_err!(
            "Failed to coerce arguments to satisfy a call to '{name}' function: got {arg_types:?}"
        ),
    }
}

// Same inputs the old Exact(Utf8 | Int64) variants took, minus the cast of string columns.
fn coerce_topk_arg(is_string: bool, data_type: &DataType) -> Option<DataType> {
    use DataType::*;

    match (is_string, data_type) {
        (true, Utf8 | LargeUtf8 | Utf8View) => Some(data_type.clone()),
        (true, _) => can_cast_types(data_type, &Utf8).then_some(Utf8),
        (false, Null | Int8 | Int16 | Int32 | Int64 | UInt8 | UInt16 | UInt32) => Some(Int64),
        (false, _) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_coerce_topk_args_keeps_string_types() {
        for string_type in [DataType::Utf8, DataType::LargeUtf8, DataType::Utf8View] {
            let args = [string_type.clone(), DataType::Utf8View, DataType::Int64];
            assert_eq!(coerce_topk_args("f", 2, &args).unwrap(), args.to_vec());
        }
    }

    #[test]
    fn test_coerce_topk_args_widens_k_and_cap() {
        let args = [DataType::Utf8View, DataType::Int32, DataType::UInt8];
        assert_eq!(
            coerce_topk_args("f", 1, &args).unwrap(),
            vec![DataType::Utf8View, DataType::Int64, DataType::Int64]
        );
    }

    #[test]
    fn test_coerce_topk_args_rejects_bad_calls() {
        let bad_calls: [&[DataType]; 4] = [
            &[DataType::Utf8],
            &[
                DataType::Utf8,
                DataType::Int64,
                DataType::Int64,
                DataType::Int64,
            ],
            &[DataType::Utf8, DataType::Utf8],
            &[DataType::Utf8, DataType::Float64],
        ];
        for args in bad_calls {
            let err = coerce_topk_args("approx_topk", 1, args).unwrap_err();
            assert!(
                err.to_string()
                    .contains("Failed to coerce arguments to satisfy a call to 'approx_topk'"),
                "{err}"
            );
        }
    }
}
