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

use std::{
    iter::zip,
    sync::{Arc, LazyLock as Lazy},
};

use arrow::array::StringArray;
use config::utils::json;
use datafusion::{
    arrow::{array::ArrayRef, datatypes::DataType},
    common::cast::as_string_array,
    error::DataFusionError,
    logical_expr::{ColumnarValue, ScalarUDF, Volatility},
    prelude::create_udf,
    sql::sqlparser::parser::ParserError,
};

pub const SPATH_UDF_NAME: &str = "spath";

pub static SPATH_UDF: Lazy<ScalarUDF> = Lazy::new(|| {
    create_udf(
        SPATH_UDF_NAME,
        vec![DataType::Utf8, DataType::Utf8],
        DataType::Utf8,
        Volatility::Immutable,
        Arc::new(spath_impl),
    )
});

pub fn spath_impl(args: &[ColumnarValue]) -> datafusion::error::Result<ColumnarValue> {
    log::debug!("Inside spath");
    if args.len() != 2 {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "UDF params should be: spath(field, path)".to_string(),
            )),
            None,
        ));
    }
    let args = ColumnarValue::values_to_arrays(args)?;

    let field = as_string_array(&args[0])?;
    let path = as_string_array(&args[1])?;

    let array = zip(field.iter(), path.iter())
        .map(|(field, path)| {
            let path = path?;
            let parsed: json::Value = json::from_str(field?).ok()?;
            let value = path
                .split('.')
                .try_fold(&parsed, |v, key| v.as_object()?.get(key))?;
            Some(super::stringify_json_value(value))
        })
        .collect::<StringArray>();

    Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
}

#[cfg(test)]
mod tests {
    use arrow::array::{Array, StringArray};
    use datafusion::{
        arrow::{
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        assert_batches_eq,
        datasource::MemTable,
        prelude::SessionContext,
    };

    use super::*;

    #[test]
    fn test_spath_impl_direct_nested_path() {
        let json_val = StringArray::from(vec![r#"{"a":{"b":"found"}}"#]);
        let path = StringArray::from(vec!["a.b"]);
        let args = [
            ColumnarValue::Array(Arc::new(json_val)),
            ColumnarValue::Array(Arc::new(path)),
        ];
        let result = spath_impl(&args).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<StringArray>().unwrap();
            assert_eq!(out.value(0), "found");
        } else {
            panic!("expected array result");
        }
    }

    #[test]
    fn test_spath_impl_missing_path_returns_null() {
        let json_val = StringArray::from(vec![r#"{"a":1}"#]);
        let path = StringArray::from(vec!["b.c"]);
        let args = [
            ColumnarValue::Array(Arc::new(json_val)),
            ColumnarValue::Array(Arc::new(path)),
        ];
        let result = spath_impl(&args).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<StringArray>().unwrap();
            assert!(out.is_null(0));
        } else {
            panic!("expected array result");
        }
    }

    #[test]
    fn spath_distinguishes_json_null_from_unresolvable_paths() {
        let rows = [
            (Some(r#"{"a":{"":{"b":"Å"}}}"#), Some("a..b"), Some("Å")),
            (Some(r#"{"":false}"#), Some(""), Some("false")),
            (Some(r#"{"a":null}"#), Some("a"), Some("null")),
            (Some(r#"{"a":[1,2]}"#), Some("a"), Some("[1,2]")),
            (Some(r#"{"a":[1,2]}"#), Some("a.0"), None),
            (Some(r#"{"a":42}"#), Some("a.b"), None),
            (Some("{"), Some("a"), None),
            (Some(r#"{"a":42}"#), None, None),
            (None, Some("a"), None),
        ];
        let fields: StringArray = rows.iter().map(|r| r.0).collect();
        let paths: StringArray = rows.iter().map(|r| r.1).collect();
        let args = [
            ColumnarValue::Array(Arc::new(fields)),
            ColumnarValue::Array(Arc::new(paths)),
        ];
        let ColumnarValue::Array(result) = spath_impl(&args).unwrap() else {
            panic!("expected array");
        };
        let actual = as_string_array(&result).unwrap();
        assert!(actual.iter().eq(rows.iter().map(|r| r.2)));
    }

    #[test]
    fn test_spath_impl_wrong_arg_count_errors() {
        assert!(spath_impl(&[]).is_err());
    }

    #[tokio::test]
    async fn test_spath_udf() {
        let sqls = [
            (
                // Should include values at index 0 to index 1 (inclusive)
                "select spath(object, 'nested.value')  from t",
                vec![
                    "+--------------------------------------+",
                    "| spath(t.object,Utf8(\"nested.value\")) |",
                    "+--------------------------------------+",
                    "| jene                                 |",
                    "|                                      |",
                    "+--------------------------------------+",
                ],
            ),
            (
                // Should include all the elements
                "select spath(object, 'unnested')  from t",
                vec![
                    "+----------------------------------+",
                    "| spath(t.object,Utf8(\"unnested\")) |",
                    "+----------------------------------+",
                    "| doe                              |",
                    "|                                  |",
                    "+----------------------------------+",
                ],
            ),
            (
                "select spath(object, 'array') as ret from t",
                vec![
                    "+------------+",
                    "| ret        |",
                    "+------------+",
                    "| [34,54,45] |",
                    "|            |",
                    "+------------+",
                ],
            ),
        ];

        // define a schema.
        let schema = Arc::new(Schema::new(vec![Field::new(
            "object",
            DataType::Utf8,
            false,
        )]));

        // define data.
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                "{\"nested\":{\"value\":\"jene\"},\"unnested\":\"doe\",\"array\":[34,54,45]}",
                "",
            ]))],
        )
        .unwrap();

        // declare a new context. In spark API, this corresponds to a new spark
        // SQLsession
        let ctx = SessionContext::new();
        ctx.register_udf(SPATH_UDF.clone());

        // declare a table in memory. In spark API, this corresponds to
        // createDataFrame(...).
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        for item in sqls {
            let df = ctx.sql(item.0).await.unwrap();
            let data = df.collect().await.unwrap();
            assert_batches_eq!(item.1, &data);
        }
    }
}
