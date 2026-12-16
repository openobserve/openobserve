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
    fmt,
    hash::{Hash, Hasher},
    sync::{Arc, OnceLock},
};

use bytes::Bytes;
use config::utils::json;
use datafusion::{
    arrow::{
        array::{Array, ArrayRef, StringArray},
        datatypes::DataType,
    },
    common::cast::as_string_array,
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
    },
};
use transform::{QUERY_FUNCTIONS, compile_vrl_function};
use vector_enrichment::TableRegistry;
use vrl::{
    compiler::{Program, TargetValueRef, TimeZone, VrlRuntime, runtime::Runtime},
    path::{OwnedSegment, OwnedValuePath, parse_value_path},
    value::{KeyString, ObjectMap, Secrets, Value as VrlValue},
};

enum CompileError {
    MissingRegistry,
    Compile(String),
}

enum ParamPath {
    Simple(KeyString),
    Nested(OwnedValuePath),
}

impl ParamPath {
    fn parse(raw: &str) -> Self {
        let trimmed = raw.trim();
        match parse_value_path(trimmed) {
            Ok(mut path) => {
                if matches!(path.segments.as_slice(), [OwnedSegment::Field(_)])
                    && let Some(OwnedSegment::Field(key)) = path.segments.pop()
                {
                    return Self::Simple(key);
                }
                Self::Nested(path)
            }
            Err(_) => Self::Simple(KeyString::from(trimmed)),
        }
    }
}

struct VrlTransformUdf {
    name: String,
    signature: Signature,
    source: String,
    org_id: String,
    params_raw: String,
    params: Arc<[ParamPath]>,
    // Compile lazily on first invoke so queries that never call a transform pay zero compile cost.
    compiled: OnceLock<std::result::Result<Arc<Program>, CompileError>>,
}

impl fmt::Debug for VrlTransformUdf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VrlTransformUdf")
            .field("name", &self.name)
            .field("signature", &self.signature)
            .finish()
    }
}

impl PartialEq for VrlTransformUdf {
    fn eq(&self, other: &Self) -> bool {
        self.name == other.name
            && self.signature == other.signature
            && self.source == other.source
            && self.org_id == other.org_id
            && self.params_raw == other.params_raw
    }
}

impl Eq for VrlTransformUdf {}

impl Hash for VrlTransformUdf {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.name.hash(state);
        self.signature.hash(state);
        self.source.hash(state);
        self.org_id.hash(state);
        self.params_raw.hash(state);
    }
}

impl ScalarUDFImpl for VrlTransformUdf {
    fn name(&self) -> &str {
        &self.name
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Utf8)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let arrays = ColumnarValue::values_to_arrays(&args.args)?;
        let len = arrays.first().map_or(args.number_rows, |a| a.len());
        let mut cols = Vec::with_capacity(arrays.len());
        for (j, arg) in arrays.iter().enumerate() {
            if j >= self.params.len() {
                return Err(DataFusionError::Execution(format!(
                    "vrl_transform UDF has no parameter name for argument {j}"
                )));
            }
            cols.push(as_string_array(arg)?);
        }

        let program =
            self.compiled
                .get_or_init(|| match compile_vrl_function(&self.source, &self.org_id) {
                    Ok(result) => {
                        let Some(registry) = result.config.get_custom::<TableRegistry>() else {
                            return Err(CompileError::MissingRegistry);
                        };
                        registry.finish_load();
                        Ok(Arc::new(result.program))
                    }
                    Err(err) => Err(CompileError::Compile(err.to_string())),
                });

        let res_data_vec = match program {
            Ok(program) => eval_vrl_rows(program, &self.params, &cols, len),
            Err(CompileError::MissingRegistry) => {
                return Err(DataFusionError::Execution(
                    "vrl_transform UDF is missing its enrichment table registry".to_string(),
                ));
            }
            Err(CompileError::Compile(err)) => {
                log::error!("Error in vrl_transform UDF: {err}");
                vec![String::new(); len]
            }
        };
        let result = StringArray::from(res_data_vec);
        Ok(ColumnarValue::from(Arc::new(result) as ArrayRef))
    }
}

pub fn get_all_transform(org_id: &str) -> Result<Vec<ScalarUDF>> {
    // Keys are "{org_id}/{fn_name}" so match org as a prefix up to the separator.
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

pub fn apply_vrl_fn(runtime: &mut Runtime, program: Program) -> json::Value {
    let mut value = VrlValue::from(String::new());
    let mut metadata = VrlValue::from(BTreeMap::new());
    let mut secrets = Secrets::new();
    let mut target = TargetValueRef {
        value: &mut value,
        metadata: &mut metadata,
        secrets: &mut secrets,
    };
    resolve_vrl_target(runtime, &mut target, &program, &TimeZone::Local)
}

fn get_udf_vrl(
    fn_name: String,
    source: &str,
    params: &str,
    num_args: u8,
    org_id: &str,
) -> Result<ScalarUDF> {
    let udf = VrlTransformUdf {
        name: fn_name,
        signature: Signature::exact(
            vec![DataType::Utf8; num_args as usize],
            Volatility::Immutable,
        ),
        source: source.trim().to_owned(),
        org_id: org_id.to_owned(),
        params_raw: params.to_owned(),
        params: params.split(',').map(ParamPath::parse).collect(),
        compiled: OnceLock::new(),
    };
    Ok(ScalarUDF::new_from_impl(udf))
}

fn eval_vrl_rows(
    program: &Program,
    in_params: &[ParamPath],
    cols: &[&StringArray],
    len: usize,
) -> Vec<String> {
    let mut res_data_vec = Vec::with_capacity(len);
    let mut runtime = Runtime::new(vrl::prelude::state::RuntimeState::default());
    let mut obj = ObjectMap::new();
    let mut metadata = VrlValue::from(BTreeMap::new());
    let mut secrets = Secrets::new();
    let timezone = TimeZone::Local;

    for i in 0..len {
        obj.clear();
        let mut target_val = VrlValue::Object(std::mem::take(&mut obj));
        for (param, col) in in_params.iter().zip(cols) {
            let val = VrlValue::Bytes(Bytes::copy_from_slice(col.value(i).as_bytes()));
            match param {
                ParamPath::Simple(key) => {
                    if let VrlValue::Object(map) = &mut target_val {
                        map.insert(key.clone(), val);
                    }
                }
                ParamPath::Nested(path) => {
                    target_val.insert(path, val);
                }
            }
        }
        let mut target = TargetValueRef {
            value: &mut target_val,
            metadata: &mut metadata,
            secrets: &mut secrets,
        };
        let result = resolve_vrl_target(&mut runtime, &mut target, program, &timezone);
        if let VrlValue::Object(reclaimed) = target_val {
            obj = reclaimed;
        }
        if let VrlValue::Object(map) = &mut metadata {
            map.clear();
        } else {
            metadata = VrlValue::from(BTreeMap::new());
        }
        secrets = Secrets::new();
        runtime.clear();

        if result != json::Value::Null {
            res_data_vec.push(json::get_string_value(&result));
        } else {
            res_data_vec.push(String::new());
        }
    }
    res_data_vec
}

fn resolve_vrl_target(
    runtime: &mut Runtime,
    target: &mut TargetValueRef<'_>,
    program: &Program,
    timezone: &TimeZone,
) -> json::Value {
    let result = match VrlRuntime::default() {
        VrlRuntime::Ast => runtime.resolve(target, program, timezone),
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
        datasource::MemTable,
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

    // Mirrors get_udf_vrl: each argument is bound, then the stored body is appended.
    fn as_udf_program(stored: &str, param: &str, value: &str) -> String {
        format!(" .{param} = \"{value}\" \n \n {stored}")
    }

    fn run_udf(body: &str, value: &str) -> json::Value {
        let source = as_udf_program(&as_stored(body), "row", value);
        let compiled = compile_vrl_function(&source, "udf_panic_test").unwrap();
        let mut runtime = Runtime::new(vrl::prelude::state::RuntimeState::default());
        apply_vrl_fn(&mut runtime, compiled.program)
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

    #[tokio::test]
    async fn vrl_udf_multi_row_batch_isolates_state_and_handles_multi_params() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Utf8, false),
            Field::new("b", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["alpha", "beta", "gamma", "delta"])),
                Arc::new(StringArray::from(vec!["1", "2", "3", "4"])),
            ],
        )
        .unwrap();

        let udf = get_udf_vrl(
            "join_upper".to_string(),
            "x = upcase!(string!(.first))\n. = x + \":\" + string!(.second)",
            "first, second",
            2,
            "org1",
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(udf);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let result = ctx
            .sql("SELECT join_upper(a, b) FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let out = result[0]
            .column(0)
            .as_any()
            .downcast_ref::<StringArray>()
            .unwrap();
        let got: Vec<&str> = (0..out.len()).map(|i| out.value(i)).collect();
        assert_eq!(got, vec!["ALPHA:1", "BETA:2", "GAMMA:3", "DELTA:4"]);
    }

    #[tokio::test]
    async fn vrl_udf_preserves_dotted_parameter_paths() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("role", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["alice", "bob"])),
                Arc::new(StringArray::from(vec!["admin", "viewer"])),
            ],
        )
        .unwrap();

        let single = get_udf_vrl(
            "extract_user".to_string(),
            ". = .user.name\n.",
            "user.name",
            1,
            "org1",
        )
        .unwrap();
        let multi = get_udf_vrl(
            "format_user".to_string(),
            ". = string!(.user.name) + \"/\" + string!(.user.role)\n.",
            "user.name, user.role",
            2,
            "org1",
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(single);
        ctx.register_udf(multi);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let result = ctx
            .sql("SELECT extract_user(name), format_user(name, role) FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let col0 = as_string_array(result[0].column(0)).unwrap();
        let col1 = as_string_array(result[0].column(1)).unwrap();
        assert_eq!(
            (0..col0.len()).map(|i| col0.value(i)).collect::<Vec<_>>(),
            vec!["alice", "bob"]
        );
        assert_eq!(
            (0..col1.len()).map(|i| col1.value(i)).collect::<Vec<_>>(),
            vec!["alice/admin", "bob/viewer"]
        );
    }

    #[tokio::test]
    async fn vrl_udf_compiles_lazily_on_first_invoke() {
        let broken = get_udf_vrl(
            "broken_fn".to_string(),
            "this is not valid vrl {{{",
            "col1",
            1,
            "org1",
        )
        .unwrap();
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec!["x", "y"]))],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(broken);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let count = ctx
            .sql("SELECT count(*) FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        assert_eq!(count[0].num_rows(), 1);

        let invoked = ctx
            .sql("SELECT broken_fn(log) FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let out = as_string_array(invoked[0].column(0)).unwrap();
        assert_eq!(
            (0..out.len()).map(|i| out.value(i)).collect::<Vec<_>>(),
            vec!["", ""]
        );
    }

    #[tokio::test]
    async fn vrl_udf_preserves_index_parameter_path() {
        match ParamPath::parse("[0]") {
            ParamPath::Nested(path) => {
                assert_eq!(path.segments.as_slice(), &[OwnedSegment::Index(0)]);
            }
            ParamPath::Simple(_) => panic!("expected Nested path for [0]"),
        }

        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec!["alpha", "beta"]))],
        )
        .unwrap();
        let udf = get_udf_vrl(
            "idx_upper".to_string(),
            ". = upcase!(string!(.[0]))\n.",
            "[0]",
            1,
            "org1",
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(udf);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let result = ctx
            .sql("SELECT idx_upper(log) FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let out = as_string_array(result[0].column(0)).unwrap();
        assert_eq!(
            (0..out.len()).map(|i| out.value(i)).collect::<Vec<_>>(),
            vec!["ALPHA", "BETA"]
        );
    }

    #[tokio::test]
    async fn vrl_udf_zero_arg_constant_uses_number_rows() {
        let udf = get_udf_vrl("const_tag".to_string(), ". = \"ok\"\n.", "", 0, "org1").unwrap();

        let direct = udf
            .invoke_with_args(ScalarFunctionArgs {
                args: vec![],
                arg_fields: vec![],
                number_rows: 3,
                return_field: Arc::new(Field::new("const_tag", DataType::Utf8, true)),
                config_options: Arc::new(datafusion::config::ConfigOptions::default()),
            })
            .unwrap();
        let ColumnarValue::Array(arr) = direct else {
            panic!("expected Array result for 0-arg UDF");
        };
        let str_arr = as_string_array(&arr).unwrap();
        assert_eq!(str_arr.len(), 3);
        assert_eq!(
            (0..str_arr.len())
                .map(|i| str_arr.value(i))
                .collect::<Vec<_>>(),
            vec!["ok", "ok", "ok"]
        );

        let schema = Arc::new(Schema::new(vec![Field::new("id", DataType::Int64, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from(vec![1, 2, 3]))],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(udf);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let result = ctx
            .sql("SELECT const_tag() FROM t")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let out = as_string_array(result[0].column(0)).unwrap();
        assert_eq!(
            (0..out.len()).map(|i| out.value(i)).collect::<Vec<_>>(),
            vec!["ok", "ok", "ok"]
        );
    }
}
