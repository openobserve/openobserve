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
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};

use config::utils::json;
use datafusion::{
    arrow::{
        array::{Array, ArrayRef, StringArray},
        datatypes::DataType,
    },
    common::cast::as_string_array,
    error::{DataFusionError, Result},
    logical_expr::{ColumnarValue, ScalarUDF, Volatility},
    prelude::create_udf,
};
use transform::{QUERY_FUNCTIONS, compile_vrl_function, get_vrl_compiler_config};
use vector_enrichment::TableRegistry;
use vrl::{
    compiler::{Program, TargetValueRef, VrlRuntime, compile_with_external, runtime::Runtime},
    diagnostic::Formatter,
    path::OwnedValuePath,
    value::{Secrets, Value},
};

type FnType = Arc<dyn Fn(&[ColumnarValue]) -> Result<ColumnarValue> + Sync + Send>;

/// A query function compiled once per query, with the paths its arguments are written to.
struct CompiledUdf {
    params: Vec<OwnedValuePath>,
    program: Program,
}

fn create_user_df(fn_name: &str, num_args: u8, pow_scalar: FnType) -> ScalarUDF {
    let mut input_vec = vec![];
    for _i in 0..num_args {
        input_vec.push(DataType::Utf8);
    }
    create_udf(
        fn_name,
        input_vec,
        DataType::Utf8,
        Volatility::Immutable,
        pow_scalar,
    )
}

pub fn get_all_transform(org_id: &str) -> Result<Vec<ScalarUDF>> {
    // Keys are "{org_id}/{fn_name}" (see get_transforms in pipeline execution),
    // so the org must be matched as a PREFIX up to the separator.
    //
    // This previously used `key().contains(org_id)`, a substring match that
    // collided three ways: an org whose id prefixed another's ("acme" matching
    // "acme-prod/..."), an org whose id appeared mid-key ("prod" matching
    // "acme-prod/..."), and — because the match was not confined to the org
    // segment at all — an org whose id appeared in any FUNCTION name anywhere
    // ("parse" matching "otherorg/parse_json"). The result was another
    // tenant's VRL functions being registered into this org's query context,
    // and same-named functions from two orgs shadowing each other in
    // DashMap-iteration order. Mirrors get_all_transform_keys, which was
    // already correct.
    let org_prefix = format!("{org_id}/");
    let mut udf_list = Vec::new();
    for transform in QUERY_FUNCTIONS.iter() {
        if transform.key().starts_with(&org_prefix) {
            udf_list.push(get_udf_vrl(
                transform.name.clone(),
                transform.function.as_str(),
                &transform.params,
                transform.num_args,
                org_id,
            )?);
        }
    }
    Ok(udf_list)
}

fn get_udf_vrl(
    fn_name: String,
    source: &str,
    params: &str,
    num_args: u8,
    org_id: &str,
) -> Result<ScalarUDF> {
    let source = source.trim().to_owned();
    let params = params.to_owned();
    let org_id = org_id.to_owned();
    let compiled = OnceLock::new();

    let vrl_calc = Arc::new(move |args: &[ColumnarValue]| {
        let args = ColumnarValue::values_to_arrays(args)?;
        let Some(len) = args.first().map(|arg| arg.len()) else {
            return Err(DataFusionError::Execution(
                "vrl_transform UDF needs at least one argument".to_string(),
            ));
        };
        let columns = args
            .iter()
            .map(|arg| as_string_array(arg))
            .collect::<Result<Vec<_>>>()?;
        let num_params = params.split(',').count();
        if num_params < columns.len() {
            return Err(DataFusionError::Execution(format!(
                "vrl_transform UDF has no parameter name for argument {num_params}"
            )));
        }

        let compiled = compiled.get_or_init(|| {
            compile_udf(&source, &params, columns.len(), &org_id)
                .inspect_err(|e| log::error!("Error in vrl_transform UDF: {e}"))
                .ok()
        });
        let mut runtime = Runtime::new(vrl::prelude::state::RuntimeState::default());
        let result = (0..len)
            .map(|i| {
                let Some(udf) = compiled else {
                    return String::new();
                };
                let row = columns.iter().map(|column| column.value(i));
                match apply_vrl_fn(&mut runtime, udf, row) {
                    json::Value::Null => String::new(),
                    result => json::get_string_value(&result),
                }
            })
            .collect::<Vec<_>>();
        let result = StringArray::from(result);
        Ok(ColumnarValue::from(Arc::new(result) as ArrayRef))
    });

    Ok(create_user_df(fn_name.as_str(), num_args, vrl_calc))
}

fn compile_udf(
    source: &str,
    params: &str,
    num_args: usize,
    org_id: &str,
) -> std::result::Result<CompiledUdf, String> {
    // VRL itself resolves the names and types, as if each argument were a string literal.
    let assignments = params
        .split(',')
        .take(num_args)
        .map(|param| format!(" .{param} = \"\" \n"))
        .collect::<String>();
    let arguments = compile_vrl_function(&assignments, org_id)
        .map_err(|e| e.to_string())?
        .program;
    let external = arguments.final_type_info().state.external;
    let params = arguments
        .info()
        .target_assignments
        .iter()
        .map(|target| target.path.clone())
        .collect();
    let compiler = get_vrl_compiler_config(org_id);
    let result = compile_with_external(source, &compiler.functions, &external, compiler.config)
        .map_err(|e| Formatter::new(source, e).to_string())?;
    let Some(registry) = result.config.get_custom::<TableRegistry>() else {
        return Err("missing enrichment table registry".to_string());
    };
    registry.finish_load();
    Ok(CompiledUdf {
        params,
        program: result.program,
    })
}

fn apply_vrl_fn<'a>(
    runtime: &mut Runtime,
    udf: &CompiledUdf,
    args: impl Iterator<Item = &'a str>,
) -> json::Value {
    let mut value = Value::from("");
    for (param, arg) in udf.params.iter().zip(args) {
        value.insert(param, arg);
    }
    let mut metadata = Value::from(BTreeMap::new());
    let mut target = TargetValueRef {
        value: &mut value,
        metadata: &mut metadata,
        secrets: &mut Secrets::new(),
    };
    let timezone = vrl::compiler::TimeZone::Local;
    runtime.clear();
    let result = match VrlRuntime::default() {
        VrlRuntime::Ast => runtime.resolve(&mut target, &udf.program, &timezone),
    };
    match result {
        // A program returning non-UTF-8 bytes, as the decode_* family can, has no JSON form.
        Ok(res) => match res.try_into() {
            Ok(val) => val,
            Err(err) => {
                log::error!("vrl_transform result conversion error: {err}");
                json::Value::Null
            }
        },
        Err(err) => {
            log::error!("vrl_transform execute error: {err}");
            json::Value::Null
        }
    }
}

#[cfg(test)]
mod tests {
    use config::meta::function::Transform;

    fn seed(key: &str, name: &str) {
        QUERY_FUNCTIONS.insert(
            key.to_string(),
            Transform {
                function: ".".to_string(),
                name: name.to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );
    }

    #[test]
    fn get_all_transform_matches_the_org_prefix_not_a_substring() {
        seed("acme/acme_fn", "acme_fn");
        seed("acme-prod/prod_fn", "prod_fn");
        seed("otherorg/parse_json", "parse_json");

        let names = |org: &str| -> Vec<String> {
            get_all_transform(org)
                .unwrap()
                .iter()
                .map(|u| u.name().to_string())
                .collect()
        };

        let acme = names("acme");
        assert!(
            acme.iter().any(|i: &String| i == "acme_fn"),
            "own transform missing"
        );
        assert!(
            !acme.iter().any(|i: &String| i == "prod_fn"),
            "org-prefix collision: acme must not see acme-prod's transform"
        );

        let prod = names("acme-prod");
        assert!(prod.iter().any(|i: &String| i == "prod_fn"));
        assert!(!prod.iter().any(|i: &String| i == "acme_fn"));

        // The org id must not match inside a FUNCTION name either.
        assert!(
            names("parse").is_empty(),
            "function-name collision: an org named `parse` must not see otherorg/parse_json"
        );

        // A bare org id that is a prefix without the separator must not match.
        assert!(names("acm").is_empty(), "partial org id must not match");

        QUERY_FUNCTIONS.remove("acme/acme_fn");
        QUERY_FUNCTIONS.remove("acme-prod/prod_fn");
        QUERY_FUNCTIONS.remove("otherorg/parse_json");
    }

    use datafusion::{
        arrow::{
            array::Int64Array,
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        config::ConfigOptions,
        datasource::MemTable,
        logical_expr::ScalarFunctionArgs,
        prelude::SessionContext,
    };

    use super::*;

    #[tokio::test]
    async fn vrl_udf_test() {
        let sql = "select pod_id, vrltest(log) from t";

        // define a schema.
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8, false),
            Field::new("pod_id", DataType::Int64, false),
        ]));

        // define data.
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                "2 123456789010 eni-1235b8ca123456789 - - - - - - - 1431280876 1431280934 - NODATA",
                "2 123456789010 eni-1235b8ca123456789 - - - - - - - 1431280876 1431280934 - NODATA",
                "2 123456789010 eni-1235b8ca123456789 - - - - - - - 1431280876 1431280934 - NODATA",
                "2 123456789010 eni-1235b8ca123456789 - - - - - - - 1431280876 1431280934 - NODATA",
            ])),
                Arc::new(Int64Array::from(vec![1, 2, 1, 2])),
            ],
        )
        .unwrap();

        let vrl_udf = get_udf_vrl(
            "vrltest".to_string(),
            " . = parse_aws_vpc_flow_log!(.col1) \n .http_code=200 \n .",
            "col1",
            1,
            "org1",
        )
        .unwrap();

        // declare a new context. In spark API, this corresponds to a new spark
        // SQLsession
        let ctx = SessionContext::new();
        ctx.register_udf(vrl_udf.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let df = ctx.sql(sql).await.unwrap();
        df.clone().show().await.unwrap();
        df.schema().fields().iter().for_each(|f| {
            println!("field: {f:?}");
        });
        let result = df.collect().await.unwrap();
        let count = result.iter().map(|batch| batch.num_rows()).sum::<usize>();
        assert_eq!(count, 4);
    }

    // Mirrors save_function: a VRL body is stored verbatim only when it already ends in '.'.
    fn as_stored(body: &str) -> String {
        if body.ends_with('.') {
            body.to_string()
        } else {
            format!("{body} \n .")
        }
    }

    fn run_udf(body: &str, value: &str) -> json::Value {
        let compiled = compile_udf(&as_stored(body), "row", 1, "udf_panic_test").unwrap();
        let mut runtime = Runtime::new(vrl::prelude::state::RuntimeState::default());
        apply_vrl_fn(&mut runtime, &compiled, [value].into_iter())
    }

    #[test]
    fn a_bare_byte_string_result_reports_instead_of_panicking() {
        // A body already ending in '.' keeps its own final expression, so decoded bytes reach
        // the conversion; "//8=" decodes to 0xFF 0xFF, which has no JSON string form.
        let body = "decode_base64!(.row)\n# returns the raw decoded bytes.";
        assert_eq!(
            run_udf(body, "//8="),
            json::Value::Null,
            "the UDF must degrade, not abort the query thread"
        );
    }

    #[test]
    fn the_same_bytes_inside_an_object_still_convert() {
        // Object and Array serialise losslessly through a lossy Serialize impl, so only a bare
        // byte string is fallible; this pins that the fix does not change the object case.
        let body = "decode_base64!(.row)";
        assert!(run_udf(body, "//8=").is_object());
    }

    #[test]
    fn a_convertible_result_is_returned_unchanged() {
        let body = "upcase!(.row)\n# uppercased.";
        assert_eq!(run_udf(body, "ok"), json::Value::String("OK".into()));
    }

    fn call_udf(body: &str, params: &str, columns: Vec<Vec<Option<&str>>>) -> Vec<String> {
        let num_args = columns.len();
        let udf = get_udf_vrl("f".to_string(), body, params, num_args as u8, "org1").unwrap();
        let number_rows = columns[0].len();
        let arg_field = Arc::new(Field::new("a", DataType::Utf8, true));
        let args = ScalarFunctionArgs {
            args: columns
                .into_iter()
                .map(|column| ColumnarValue::Array(Arc::new(StringArray::from(column))))
                .collect(),
            arg_fields: vec![arg_field; num_args],
            number_rows,
            return_field: Arc::new(Field::new("f", DataType::Utf8, true)),
            config_options: Arc::new(ConfigOptions::default()),
        };
        let out = udf.invoke_with_args(args).unwrap().into_array(1).unwrap();
        let out = out.as_any().downcast_ref::<StringArray>().unwrap();
        (0..out.len()).map(|i| out.value(i).to_string()).collect()
    }

    #[test]
    fn each_row_binds_its_own_arguments() {
        let columns = vec![
            vec![Some("a"), None, Some("c")],
            vec![Some("1"), Some("2"), None],
        ];
        assert_eq!(
            call_udf(". = .x.y + \"-\" + .z", "x.y ,z", columns),
            ["a-1", "-2", "c-"]
        );
    }

    #[test]
    fn a_failing_row_is_empty_and_the_next_row_still_runs() {
        let columns = vec![vec![Some("1"), Some("x"), Some("3")]];
        assert_eq!(
            call_udf(". = to_int!(.row)", "row", columns),
            ["1", "", "3"]
        );
    }

    #[test]
    fn a_variable_does_not_leak_into_the_next_row() {
        let body = "if .row == \"x\" { m.a = .row; . = m } else { m.b = .row; . = m }\n.";
        let columns = vec![vec![Some("x"), Some("y")]];
        assert_eq!(
            call_udf(body, "row", columns),
            [r#"{"a":"x"}"#, r#"{"b":"y"}"#]
        );
    }

    #[test]
    fn arguments_are_strings_to_the_compiler() {
        let rows = || vec![vec![Some("a"), Some("b")]];
        assert_eq!(call_udf(". = upcase(.row)", "row", rows()), ["A", "B"]);
        // Handling an error that cannot happen is a compile error, which gives empty rows.
        let body = ". = upcase(.row) ?? \"x\"";
        assert_eq!(call_udf(body, "row", rows()), ["", ""]);
    }

    #[tokio::test]
    async fn vrl_udf_every_short_mix_of_braces_and_escapes_round_trips() {
        let alphabet = ['\\', '{', '}', '"', 'a', '\n'];
        let mut payloads = vec![String::new()];
        let mut all = Vec::new();
        for _ in 0..4 {
            payloads = payloads
                .iter()
                .flat_map(|p| alphabet.iter().map(move |c| format!("{p}{c}")))
                .collect();
            all.extend(payloads.iter().cloned());
        }
        let got = echo_rows(all.iter().map(String::as_str).collect()).await;
        for (want, got) in all.iter().zip(&got) {
            assert_eq!(got, want, "row value must round-trip verbatim");
        }
    }

    async fn echo_rows(payloads: Vec<&str>) -> Vec<String> {
        let sql = "select echo(log) as ret from t";
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch =
            RecordBatch::try_new(schema.clone(), vec![Arc::new(StringArray::from(payloads))])
                .unwrap();
        let vrl_udf = get_udf_vrl("echo".to_string(), " . = .col1", "col1", 1, "org1").unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(vrl_udf);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        result
            .iter()
            .flat_map(|batch| {
                let out = batch
                    .column(0)
                    .as_any()
                    .downcast_ref::<StringArray>()
                    .unwrap();
                (0..out.len())
                    .map(|i| out.value(i).to_string())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    #[tokio::test]
    async fn vrl_udf_row_value_with_template_braces_round_trips() {
        let payloads = vec![
            "hello {{ user }}",
            "{{",
            "}}",
            "{{}}",
            "a {b} c",
            r"\{{ x }}",
            r"{\",
            "{{{{ nested }}}}",
            r"\}}",
            r"a\}} b",
            r"\\}}",
        ];
        let got = echo_rows(payloads.clone()).await;
        assert_eq!(got, payloads, "row values must round-trip verbatim");
    }

    #[tokio::test]
    async fn vrl_udf_row_value_cannot_break_out_of_the_string_literal() {
        let sql = "select echo(log) as ret from t";
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));

        // Escaping only `"` would let the trailing `\` un-escape the next quote and break out.
        let payload = r#"x\" + "INJECTED" + \""#;
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![payload]))],
        )
        .unwrap();

        let vrl_udf = get_udf_vrl("echo".to_string(), " . = .col1", "col1", 1, "org1").unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(vrl_udf);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        let out = result[0]
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        assert_eq!(out.value(0), payload, "row value must round-trip verbatim");
    }
}
