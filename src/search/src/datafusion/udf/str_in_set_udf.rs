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

//! `str_in_set(value, 'a,b,c')`: whether `value` is one of the comma-separated items.
//!
//! An `IN` list is one expression per item, and each planning pass walks them all: ten
//! thousand ids take seconds to plan before a row is read. Here the items are one literal,
//! so a set of any size plans like a short query, and the scan tests each row against a hash
//! set built once. Unlike `IN`, it cannot use an inverted index or a bloom filter.

use std::sync::{Arc, LazyLock as Lazy};

use datafusion::{
    arrow::{
        array::{Array, ArrayRef, BooleanArray},
        datatypes::DataType,
    },
    common::cast::{as_large_string_array, as_string_array, as_string_view_array},
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, TypeSignature,
        Volatility,
    },
    scalar::ScalarValue,
};
use hashbrown::HashSet;
use parking_lot::Mutex;

pub const STR_IN_SET_UDF_NAME: &str = "str_in_set";

/// Separates the items of the set; an item cannot contain it.
pub const STR_IN_SET_SEPARATOR: char = ',';

pub static STR_IN_SET_UDF: Lazy<ScalarUDF> = Lazy::new(|| ScalarUDF::from(StrInSetUdf::new()));

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct StrInSetUdf {
    signature: Signature,
}

impl StrInSetUdf {
    fn new() -> Self {
        let value_types = [DataType::Utf8View, DataType::Utf8, DataType::LargeUtf8];
        Self {
            signature: Signature::one_of(
                value_types
                    .into_iter()
                    .map(|value| TypeSignature::Exact(vec![value, DataType::Utf8]))
                    .collect(),
                Volatility::Immutable,
            ),
        }
    }
}

impl ScalarUDFImpl for StrInSetUdf {
    fn name(&self) -> &str {
        STR_IN_SET_UDF_NAME
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Boolean)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let [values, items] = args.args.as_slice() else {
            return Err(DataFusionError::Execution(format!(
                "{STR_IN_SET_UDF_NAME} expects a value and a set"
            )));
        };
        let ColumnarValue::Scalar(
            ScalarValue::Utf8(items) | ScalarValue::Utf8View(items) | ScalarValue::LargeUtf8(items),
        ) = items
        else {
            return Err(DataFusionError::Execution(format!(
                "{STR_IN_SET_UDF_NAME} expects the set as a string literal"
            )));
        };
        let Some(items) = items else {
            return Ok(ColumnarValue::Scalar(ScalarValue::Boolean(None)));
        };
        let set = item_set(items);
        match values {
            // Parquet pushdown replaces a constant or missing column with a scalar.
            ColumnarValue::Scalar(value) => {
                let found = match value {
                    ScalarValue::Utf8(value)
                    | ScalarValue::Utf8View(value)
                    | ScalarValue::LargeUtf8(value) => {
                        value.as_deref().map(|value| set.contains(value))
                    }
                    _ => None,
                };
                Ok(ColumnarValue::Scalar(ScalarValue::Boolean(found)))
            }
            ColumnarValue::Array(values) => {
                let test = |value: Option<&str>| value.map(|value| set.contains(value));
                let found: BooleanArray = match values.data_type() {
                    DataType::Utf8View => as_string_view_array(values)?.iter().map(test).collect(),
                    DataType::LargeUtf8 => {
                        as_large_string_array(values)?.iter().map(test).collect()
                    }
                    _ => as_string_array(values)?.iter().map(test).collect(),
                };
                Ok(ColumnarValue::Array(Arc::new(found) as ArrayRef))
            }
        }
    }
}

type ItemSet = HashSet<Box<str>>;

/// A literal and the set it names.
type KeptSet = (Arc<str>, Arc<ItemSet>);

/// Sets kept between calls: the scan calls once per batch with the same literal.
const KEPT_SETS: usize = 8;

static SETS: Lazy<Mutex<Vec<KeptSet>>> = Lazy::new(Default::default);

/// The set a literal names, most recently used first.
fn item_set(items: &str) -> Arc<ItemSet> {
    let mut sets = SETS.lock();
    if let Some(position) = sets.iter().position(|(literal, _)| **literal == *items) {
        let kept = sets.remove(position);
        let set = kept.1.clone();
        sets.insert(0, kept);
        return set;
    }
    let set: Arc<ItemSet> = Arc::new(
        items
            .split(STR_IN_SET_SEPARATOR)
            .filter(|item| !item.is_empty())
            .map(Box::from)
            .collect(),
    );
    sets.insert(0, (Arc::from(items), set.clone()));
    sets.truncate(KEPT_SETS);
    set
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::{StringArray, StringViewArray},
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };

    use super::*;

    async fn matches(column: ArrayRef, items: &str) -> Vec<Option<bool>> {
        let schema = Arc::new(Schema::new(vec![Field::new(
            "id",
            column.data_type().clone(),
            true,
        )]));
        let batch = RecordBatch::try_new(schema.clone(), vec![column]).unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(STR_IN_SET_UDF.clone());
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
        let rows = ctx
            .sql(&format!("SELECT str_in_set(id, '{items}') AS found FROM t"))
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        rows[0]
            .column(0)
            .as_any()
            .downcast_ref::<BooleanArray>()
            .unwrap()
            .iter()
            .collect()
    }

    #[tokio::test]
    async fn finds_only_whole_items_in_either_string_layout() {
        let ids = vec![Some("a1"), Some("a"), None, Some("b2"), Some("")];
        let expected = vec![Some(true), Some(false), None, Some(true), Some(false)];
        let plain: ArrayRef = Arc::new(StringArray::from(ids.clone()));
        let view: ArrayRef = Arc::new(StringViewArray::from(ids));
        assert_eq!(matches(plain, "a1,b2,,c3").await, expected);
        assert_eq!(matches(view, "a1,b2,,c3").await, expected);
    }

    #[test]
    fn a_literal_is_split_once_and_the_newest_sets_are_kept() {
        let first = item_set("x1,x2");
        assert!(Arc::ptr_eq(&first, &item_set("x1,x2")));
        for other in 0..KEPT_SETS {
            item_set(&format!("y{other}"));
        }
        assert!(!Arc::ptr_eq(&first, &item_set("x1,x2")));
        assert!(SETS.lock().len() <= KEPT_SETS);
    }
}
