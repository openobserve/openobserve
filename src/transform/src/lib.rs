// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

//! Shared ownership for OpenObserve transform definitions, enrichment tables,
//! and VRL compilation. This crate deliberately has no dependency on core or
//! the search engine so both can consume the same runtime state.

use std::{
    collections::{BTreeMap, HashMap},
    sync::LazyLock,
};

use config::{
    DEFAULT_ORG, RwHashMap,
    meta::{
        function::{Transform, VRLCompilerConfig, VRLResultResolver, VRLRuntimeConfig},
        stream::StreamType,
    },
    metrics,
    utils::json,
};
use vector_enrichment::{Table, TableRegistry};
use vrl::{
    compiler::{
        CompilationResult, Function, Parameter, TargetValueRef,
        function::{
            ArgumentList, Compiled, Error as FunctionError, Example, FunctionCompileContext,
            closure,
        },
        runtime::Runtime,
        state::TypeState,
    },
    prelude::NotNan,
};

pub mod enrichment;
pub mod js;

use enrichment::ENRICHMENT_TABLES;

/// Metric label recorded when a transform fails to process a record.
pub const TRANSFORM_FAILED: &str = "document_failed_transform";

/// Query and ingestion transform definitions, keyed by `org_id/function_name`.
pub static QUERY_FUNCTIONS: LazyLock<RwHashMap<String, Transform>> =
    LazyLock::new(Default::default);

/// Process-wide enrichment tables such as MaxMind databases.
///
/// Organization-owned stream enrichment tables live in [`ENRICHMENT_TABLES`].
static GLOBAL_ENRICHMENT_TABLES: LazyLock<RwHashMap<String, Box<dyn Table + Send + Sync>>> =
    LazyLock::new(Default::default);

/// VRL functions that reach the network, environment or host files; denied whatever the flags.
const DENIED_VRL_FUNCTIONS: &[&str] = &[
    "http_request",
    "dns_lookup",
    "reverse_dns",
    "get_env_var",
    "get_hostname",
    "parse_proto",
    "encode_proto",
    "validate_json_schema",
];

/// VRL function arguments that name a host file to read.
const DENIED_VRL_FILE_ARGUMENTS: &[(&str, &str)] =
    &[("parse_groks", "alias_sources"), ("parse_etld", "psl")];

/// Rejects calls that pass `keyword`, delegating everything else to `inner`.
#[derive(Debug)]
struct WithoutFileArgument {
    inner: Box<dyn Function>,
    keyword: &'static str,
}

impl Function for WithoutFileArgument {
    fn identifier(&self) -> &'static str {
        self.inner.identifier()
    }

    fn summary(&self) -> &'static str {
        self.inner.summary()
    }

    fn usage(&self) -> &'static str {
        self.inner.usage()
    }

    fn category(&self) -> &'static str {
        self.inner.category()
    }

    fn internal_failure_reasons(&self) -> &'static [&'static str] {
        self.inner.internal_failure_reasons()
    }

    fn return_kind(&self) -> u16 {
        self.inner.return_kind()
    }

    fn return_rules(&self) -> &'static [&'static str] {
        self.inner.return_rules()
    }

    fn notices(&self) -> &'static [&'static str] {
        self.inner.notices()
    }

    fn pure(&self) -> bool {
        self.inner.pure()
    }

    fn examples(&self) -> &'static [Example] {
        self.inner.examples()
    }

    fn compile(
        &self,
        state: &TypeState,
        ctx: &mut FunctionCompileContext,
        arguments: ArgumentList,
    ) -> Compiled {
        if arguments.optional(self.keyword).is_some() {
            return Err(Box::new(FunctionError::InvalidArgument {
                keyword: self.keyword,
                value: arguments
                    .optional_literal(self.keyword, state)
                    .ok()
                    .flatten()
                    .unwrap_or(vrl::value::Value::Null),
                error: "reading host files is not supported",
            }));
        }
        self.inner.compile(state, ctx, arguments)
    }

    fn parameters(&self) -> &'static [Parameter] {
        self.inner.parameters()
    }

    fn closure(&self) -> Option<closure::Definition> {
        self.inner.closure()
    }
}

/// A runtime failure of a query function on a row or array; an intentional `abort` is flagged.
#[derive(Debug, Clone, PartialEq)]
pub struct VrlFailure {
    detail: String,
    reason: String,
    aborted: bool,
}

impl VrlFailure {
    pub fn is_aborted(&self) -> bool {
        self.aborted
    }

    pub fn into_detail(self) -> String {
        self.detail
    }
}

/// Tallies rows on which a query function failed at runtime, so a search can report
/// one `function_error` message instead of silently returning the original rows.
#[derive(Debug, Default)]
pub struct VrlRunErrors {
    total: usize,
    failed: usize,
    first: Option<String>,
}

impl VrlRunErrors {
    pub fn record(&mut self, failure: Option<VrlFailure>) {
        self.record_rows(1, failure);
    }

    /// An error fails all `rows` of the call; an intentional abort fails none.
    pub fn record_rows(&mut self, rows: usize, failure: Option<VrlFailure>) {
        self.total += rows;
        if let Some(failure) = failure.filter(|f| !f.aborted) {
            self.failed += rows;
            self.first.get_or_insert(failure.reason);
        }
    }

    pub fn message(&self) -> Option<String> {
        let first = self.first.as_ref()?;
        Some(format!(
            "Query function failed on {} of {} rows: {first}",
            self.failed, self.total
        ))
    }
}

/// Reusable per-batch VRL metadata and secrets; resets only when mutated.
pub struct VrlBatchContext {
    metadata: vrl::value::Value,
    secrets: vrl::value::Secrets,
    default_metadata: vrl::value::Value,
    default_secrets: vrl::value::Secrets,
}

impl VrlBatchContext {
    pub fn new(org_id: &str, stream_name: &str) -> Self {
        let default_metadata = build_vrl_metadata(org_id, stream_name);
        let default_secrets = build_vrl_secrets(stream_name);
        Self {
            metadata: default_metadata.clone(),
            secrets: default_secrets.clone(),
            default_metadata,
            default_secrets,
        }
    }

    fn reset_if_mutated(&mut self) {
        if self.metadata != self.default_metadata {
            self.metadata = self.default_metadata.clone();
        }
        if self.secrets != self.default_secrets {
            self.secrets = self.default_secrets.clone();
        }
    }
}

pub fn register_global_enrichment_table<T>(name: impl Into<String>, table: T)
where
    T: Table + Send + Sync + 'static,
{
    GLOBAL_ENRICHMENT_TABLES.insert(name.into(), Box::new(table));
}

pub fn remove_global_enrichment_table(name: &str) {
    GLOBAL_ENRICHMENT_TABLES.remove(name);
}

pub async fn get_all_transform_keys(org_id: &str) -> Vec<String> {
    let org_key = format!("{org_id}/");

    QUERY_FUNCTIONS
        .iter()
        .filter_map(|transform| {
            let key = transform.key();
            key.strip_prefix(&org_key).map(ToOwned::to_owned)
        })
        .collect()
}

pub fn init_vrl_runtime() -> Runtime {
    Runtime::new(vrl::prelude::state::RuntimeState::default())
}

pub fn get_enrichment_tables(org_id: &str) -> HashMap<String, Box<dyn Table + Send + Sync>> {
    let mut tables: HashMap<String, Box<dyn Table + Send + Sync>> = org_enrichment_tables(org_id)
        .into_iter()
        .map(|(name, table)| (name, Box::new(table) as Box<dyn Table + Send + Sync>))
        .collect();

    for table in GLOBAL_ENRICHMENT_TABLES.iter() {
        tables.insert(table.key().clone(), table.value().clone());
    }

    tables
}

pub fn get_vrl_compiler_config(org_id: &str) -> VRLCompilerConfig {
    let mut functions = vrl_stdlib_functions();
    functions.append(&mut vector_enrichment::vrl_functions());
    let registry = TableRegistry::default();
    registry.load(get_enrichment_tables(org_id));
    let mut config = vrl::compiler::CompileConfig::default();
    config.set_custom(registry);
    VRLCompilerConfig { config, functions }
}

pub fn compile_vrl_function(
    source: &str,
    org_id: &str,
) -> Result<VRLRuntimeConfig, std::io::Error> {
    let external = vrl::prelude::state::ExternalEnv::default();
    let vrl_config = get_vrl_compiler_config(org_id);
    match vrl::compiler::compile_with_external(
        source,
        &vrl_config.functions,
        &external,
        vrl_config.config,
    ) {
        Ok(CompilationResult {
            program,
            warnings: _,
            config,
        }) => Ok(VRLRuntimeConfig {
            program,
            config,
            fields: vec![],
        }),
        Err(error) => Err(std::io::Error::other(
            vrl::diagnostic::Formatter::new(source, error).to_string(),
        )),
    }
}

/// Resolves names as [`get_enrichment_tables`] does; process-wide tables are not org streams.
pub fn enrichment_tables_read(
    source: &str,
    org_id: &str,
) -> Result<Vec<(String, String)>, std::io::Error> {
    let reads = enrichment::TableReads::default();
    let mut recorders: HashMap<String, Box<dyn Table + Send + Sync>> =
        org_enrichment_tables(org_id)
            .into_iter()
            .map(|(name, table)| {
                let recorder = reads.recorder(Some(table.org_id), name.clone());
                (name, Box::new(recorder) as Box<dyn Table + Send + Sync>)
            })
            .collect();
    for table in GLOBAL_ENRICHMENT_TABLES.iter() {
        let recorder = reads.recorder(None, table.key().clone());
        recorders.insert(table.key().clone(), Box::new(recorder));
    }

    let mut functions = vrl_stdlib_functions();
    functions.append(&mut vector_enrichment::vrl_functions());
    let registry = TableRegistry::default();
    registry.load(recorders);
    let mut config = vrl::compiler::CompileConfig::default();
    config.set_custom(registry);
    let external = vrl::prelude::state::ExternalEnv::default();
    if let Err(error) = vrl::compiler::compile_with_external(source, &functions, &external, config)
    {
        return Err(std::io::Error::other(
            vrl::diagnostic::Formatter::new(source, error).to_string(),
        ));
    }
    Ok(reads.org_tables())
}

pub fn apply_vrl_fn(
    runtime: &mut Runtime,
    vrl_runtime: &VRLResultResolver,
    row: json::Value,
    org_id: &str,
    stream_name: &[String],
) -> (json::Value, Option<String>) {
    let (value, failure) = apply_vrl_fn_checked(runtime, vrl_runtime, row, org_id, stream_name);
    (value, failure.map(|f| f.detail))
}

pub fn apply_vrl_fn_checked(
    runtime: &mut Runtime,
    vrl_runtime: &VRLResultResolver,
    row: json::Value,
    org_id: &str,
    stream_name: &[String],
) -> (json::Value, Option<VrlFailure>) {
    let mut metadata = build_vrl_metadata(org_id, &stream_name[0]);
    let mut secrets = build_vrl_secrets(&stream_name[0]);
    resolve_vrl_row(
        runtime,
        vrl_runtime,
        row,
        org_id,
        stream_name,
        &mut metadata,
        &mut secrets,
    )
}

pub fn apply_vrl_fn_with_context(
    runtime: &mut Runtime,
    vrl_runtime: &VRLResultResolver,
    ctx: &mut VrlBatchContext,
    row: json::Value,
    org_id: &str,
    stream_name: &[String],
) -> (json::Value, Option<VrlFailure>) {
    let out = resolve_vrl_row(
        runtime,
        vrl_runtime,
        row,
        org_id,
        stream_name,
        &mut ctx.metadata,
        &mut ctx.secrets,
    );
    ctx.reset_if_mutated();
    out
}

/// Query-time variant for one row: an intentional `abort` drops the row (returns null).
/// Array targets keep the original value, since aborting would drop a whole query result.
pub fn apply_vrl_row_checked(
    runtime: &mut Runtime,
    vrl_runtime: &VRLResultResolver,
    row: json::Value,
    org_id: &str,
    stream_name: &[String],
) -> (json::Value, Option<VrlFailure>) {
    let is_row = row.is_object();
    let (value, failure) = apply_vrl_fn_checked(runtime, vrl_runtime, row, org_id, stream_name);
    match failure {
        Some(f) if f.aborted && is_row => (json::Value::Null, Some(f)),
        failure => (value, failure),
    }
}

pub fn convert_to_vrl(value: &json::Value) -> vrl::value::Value {
    match value {
        json::Value::Null => vrl::value::Value::Null,
        json::Value::Bool(b) => vrl::value::Value::Boolean(*b),
        json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                vrl::value::Value::Integer(i)
            } else if let Some(f) = n.as_f64() {
                vrl::value::Value::Float(NotNan::new(f).unwrap_or(NotNan::new(0.0).unwrap()))
            } else {
                unimplemented!("handle other number types")
            }
        }
        json::Value::String(s) => vrl::value::Value::from(s.as_str()),
        json::Value::Array(arr) => {
            vrl::value::Value::Array(arr.iter().map(convert_to_vrl).collect())
        }
        json::Value::Object(obj) => vrl::value::Value::Object(
            obj.iter()
                .map(|(k, v)| (k.to_string().into(), convert_to_vrl(v)))
                .collect(),
        ),
    }
}

pub fn convert_from_vrl(value: &vrl::value::Value) -> json::Value {
    match value {
        vrl::value::Value::Null => json::Value::Null,
        vrl::value::Value::Boolean(b) => json::Value::Bool(*b),
        vrl::value::Value::Integer(i) => json::Value::Number(json::Number::from(*i)),
        vrl::value::Value::Float(f) => json::Value::Number(
            json::Number::from_f64(f.into_inner()).unwrap_or(json::Number::from(0)),
        ),
        vrl::value::Value::Bytes(b) => json::Value::String(String::from_utf8_lossy(b).to_string()),
        vrl::value::Value::Array(arr) => {
            json::Value::Array(arr.iter().map(convert_from_vrl).collect())
        }
        vrl::value::Value::Object(obj) => json::Value::Object(
            obj.iter()
                .map(|(k, v)| (k.to_string(), convert_from_vrl(v)))
                .collect(),
        ),
        vrl::value::Value::Timestamp(ts) => json::Value::Number(json::Number::from(
            ts.timestamp_nanos_opt().unwrap_or(0) / 1000,
        )),
        vrl::value::Value::Regex(_) => json::Value::String("regex".to_string()),
    }
}

fn first_line(msg: &str) -> String {
    msg.lines().next().unwrap_or_default().to_string()
}

fn build_vrl_metadata(org_id: &str, stream_name: &str) -> vrl::value::Value {
    let mut map = BTreeMap::new();
    map.insert("org_id".into(), vrl::value::Value::from(org_id));
    map.insert("stream_name".into(), vrl::value::Value::from(stream_name));
    vrl::value::Value::Object(map)
}

fn build_vrl_secrets(stream_name: &str) -> vrl::value::Secrets {
    let mut secrets = vrl::value::Secrets::new();
    secrets.insert(stream_name, stream_name);
    secrets
}

// Avoids `Value::from(&json::Value)` cloning the whole JSON tree before converting.
fn json_ref_to_vrl(value: &json::Value) -> vrl::value::Value {
    match value {
        json::Value::Null => vrl::value::Value::Null,
        json::Value::Bool(b) => vrl::value::Value::Boolean(*b),
        json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                vrl::value::Value::Integer(i)
            } else if n.is_f64()
                && let Some(f) = n.as_f64()
                && let Ok(not_nan) = NotNan::new(f)
            {
                vrl::value::Value::Float(not_nan)
            } else {
                vrl::value::Value::from(json::Value::Number(n.clone()))
            }
        }
        json::Value::String(s) => vrl::value::Value::from(s.as_str()),
        json::Value::Array(arr) => {
            vrl::value::Value::Array(arr.iter().map(json_ref_to_vrl).collect())
        }
        json::Value::Object(obj) => vrl::value::Value::Object(
            obj.iter()
                .map(|(k, v)| (k.as_str().into(), json_ref_to_vrl(v)))
                .collect(),
        ),
    }
}

fn resolve_vrl_row(
    runtime: &mut Runtime,
    vrl_runtime: &VRLResultResolver,
    row: json::Value,
    org_id: &str,
    stream_name: &[String],
    metadata: &mut vrl::value::Value,
    secrets: &mut vrl::value::Secrets,
) -> (json::Value, Option<VrlFailure>) {
    let mut value = json_ref_to_vrl(&row);
    let mut target = TargetValueRef {
        value: &mut value,
        metadata,
        secrets,
    };

    let timezone = vrl::compiler::TimeZone::Local;
    let result = match vrl::compiler::VrlRuntime::default() {
        vrl::compiler::VrlRuntime::Ast => {
            runtime.resolve(&mut target, &vrl_runtime.program, &timezone)
        }
    };
    match result {
        Ok(res) => match res.try_into() {
            Ok(val) => (val, None),
            Err(err) => {
                metrics::INGEST_ERRORS
                    .with_label_values(&[
                        org_id,
                        StreamType::Logs.as_str(),
                        &format!("{stream_name:?}"),
                        TRANSFORM_FAILED,
                    ])
                    .inc();
                log::debug!(
                    "{org_id}/{stream_name:?} vrl failed at processing result {err:?} on record {row:?}. Returning original row."
                );
                // Return only error message without sensitive record data
                let detail = format!("{org_id}/{stream_name:?} vrl failed: {err:?}");
                let failure = VrlFailure {
                    detail,
                    reason: first_line(&err.to_string()),
                    aborted: false,
                };
                (row, Some(failure))
            }
        },
        Err(err) => {
            let aborted = matches!(err, vrl::compiler::runtime::Terminate::Abort(_));
            if !aborted {
                metrics::INGEST_ERRORS
                    .with_label_values(&[
                        org_id,
                        StreamType::Logs.as_str(),
                        &format!("{stream_name:?}"),
                        TRANSFORM_FAILED,
                    ])
                    .inc();
            }
            log::debug!(
                "{org_id}/{stream_name:?} vrl runtime failed at getting result {err:?} on record {row:?}. Returning original row."
            );
            // Return only error message without sensitive record data
            let detail = format!("{org_id}/{stream_name:?} vrl runtime error: {err:?}");
            let failure = VrlFailure {
                detail,
                reason: first_line(&err.to_string()),
                aborted,
            };
            (row, Some(failure))
        }
    }
}

fn org_enrichment_tables(org_id: &str) -> HashMap<String, enrichment::StreamTable> {
    let mut tables = HashMap::new();
    for table in ENRICHMENT_TABLES.iter() {
        // ENRICHMENT_TABLES iterates in no fixed order, so the own-org table must win either way
        if table.org_id == org_id
            || (table.org_id == DEFAULT_ORG && !tables.contains_key(&table.stream_name))
        {
            tables.insert(table.stream_name.clone(), table.value().clone());
        }
    }
    tables
}

fn vrl_stdlib_functions() -> Vec<Box<dyn Function>> {
    vrl::stdlib::all()
        .into_iter()
        .filter(|f| !DENIED_VRL_FUNCTIONS.contains(&f.identifier()))
        .map(|f| {
            match DENIED_VRL_FILE_ARGUMENTS
                .iter()
                .find(|(name, _)| *name == f.identifier())
            {
                Some((_, keyword)) => Box::new(WithoutFileArgument { inner: f, keyword }),
                None => f,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use config::meta::function::Transform;
    use vector_enrichment::TableRegistry;

    use super::{
        enrichment::{ENRICHMENT_TABLES, StreamTable},
        *,
    };

    const NETWORK_SOURCES: [&str; 3] = [
        ".x = http_request!(\"http://127.0.0.1/\")",
        ".x = dns_lookup!(\"localhost\")",
        ".x = reverse_dns!(\"127.0.0.1\")",
    ];

    const HOST_SOURCES: [&str; 5] = [
        ".x = get_env_var!(\"HOME\")",
        ".x = get_hostname!()",
        ".x = parse_proto!(.m, \"/etc/hosts\", \"a.B\")",
        ".x = encode_proto!(.m, \"/etc/hosts\", \"a.B\")",
        ".x = validate_json_schema!(.m, \"/etc/hosts\")",
    ];

    #[test]
    fn creates_vrl_compiler_config_with_org_enrichment_tables() {
        let key = "vrl_crate_test/default/users";
        ENRICHMENT_TABLES.insert(
            key.to_string(),
            StreamTable {
                org_id: "vrl_crate_test".to_string(),
                stream_name: "users".to_string(),
                data: Arc::new(vec![]),
            },
        );

        let config = get_vrl_compiler_config("vrl_crate_test");
        let registry = config.config.get_custom::<TableRegistry>().unwrap();
        assert!(registry.table_ids().iter().any(|i| i == "users"));

        ENRICHMENT_TABLES.remove(key);
    }

    #[test]
    fn includes_registered_global_enrichment_tables() {
        let name = "vrl_crate_test_global";
        register_global_enrichment_table(
            name,
            StreamTable {
                org_id: "default".to_string(),
                stream_name: name.to_string(),
                data: Arc::new(vec![]),
            },
        );

        let config = get_vrl_compiler_config("vrl_crate_test");
        let registry = config.config.get_custom::<TableRegistry>().unwrap();
        assert!(registry.table_ids().iter().any(|i| i == name));

        remove_global_enrichment_table(name);
    }

    #[tokio::test]
    async fn returns_transform_keys_for_requested_org() {
        let key = "vrl_crate_test/test_transform";
        QUERY_FUNCTIONS.insert(
            key.to_string(),
            Transform {
                name: "test_transform".to_string(),
                function: ".".to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            },
        );

        let keys = get_all_transform_keys("vrl_crate_test").await;
        assert_eq!(keys, vec!["test_transform"]);

        QUERY_FUNCTIONS.remove(key);
    }

    fn insert_table(org_id: &str, name: &str) -> String {
        let key = format!("{org_id}/enrichment_tables/{name}");
        ENRICHMENT_TABLES.insert(
            key.clone(),
            StreamTable {
                org_id: org_id.to_string(),
                stream_name: name.to_string(),
                data: Arc::new(vec![]),
            },
        );
        key
    }

    #[test]
    fn own_org_table_wins_over_same_name_default_table() {
        let names: Vec<String> = (0..12).map(|i| format!("prec_shared_{i}")).collect();
        let mut keys = Vec::new();
        for name in &names {
            keys.push(insert_table(DEFAULT_ORG, name));
            keys.push(insert_table("prec_org_a", name));
        }

        let tables = org_enrichment_tables("prec_org_a");
        for name in &names {
            assert_eq!(tables[name].org_id, "prec_org_a", "{name}");
        }
        let reads = enrichment_tables_read(
            &format!(
                "get_enrichment_table_record!(\"{}\", {{\"k\": .k}})",
                names[0]
            ),
            "prec_org_a",
        )
        .unwrap();
        assert_eq!(reads, vec![("prec_org_a".to_string(), names[0].clone())]);

        for key in keys {
            ENRICHMENT_TABLES.remove(&key);
        }
    }

    #[test]
    fn default_only_table_stays_visible_to_other_orgs() {
        let key = insert_table(DEFAULT_ORG, "prec_default_only");

        let tables = get_enrichment_tables("prec_org_b");
        assert!(tables.contains_key("prec_default_only"));
        let source = "get_enrichment_table_record!(\"prec_default_only\", {\"k\": .k})";
        assert!(compile_vrl_function(source, "prec_org_b").is_ok());
        assert_eq!(
            enrichment_tables_read(source, "prec_org_b").unwrap(),
            vec![(DEFAULT_ORG.to_string(), "prec_default_only".to_string())]
        );

        ENRICHMENT_TABLES.remove(&key);
    }

    #[test]
    fn global_table_shadowing_an_org_table_is_not_reported() {
        let key = insert_table("prec_org_c", "prec_global_shadow");
        register_global_enrichment_table(
            "prec_global_shadow",
            StreamTable {
                org_id: "global".to_string(),
                stream_name: "prec_global_shadow".to_string(),
                data: Arc::new(vec![]),
            },
        );

        let source = "get_enrichment_table_record!(\"prec_global_shadow\", {\"k\": .k})";
        assert_eq!(
            enrichment_tables_read(source, "prec_org_c").unwrap(),
            vec![]
        );

        remove_global_enrichment_table("prec_global_shadow");
        ENRICHMENT_TABLES.remove(&key);
    }

    #[test]
    fn records_every_literal_table_once_in_read_order() {
        let first = insert_table("prec_org_d", "prec_first");
        let second = insert_table("prec_org_d", "prec_second");

        let source = r#"
            a = get_enrichment_table_record!("prec_second", {"k": .k})
            b = find_enrichment_table_records!("prec_first", {"k": .k})
            c = get_enrichment_table_record!("prec_second", {"j": .j})
            .
        "#;
        assert_eq!(
            enrichment_tables_read(source, "prec_org_d").unwrap(),
            vec![
                ("prec_org_d".to_string(), "prec_second".to_string()),
                ("prec_org_d".to_string(), "prec_first".to_string()),
            ]
        );
        assert_eq!(
            enrichment_tables_read(". = .", "prec_org_d").unwrap(),
            vec![]
        );

        ENRICHMENT_TABLES.remove(&first);
        ENRICHMENT_TABLES.remove(&second);
    }

    #[test]
    fn unknown_table_or_bad_program_does_not_compile() {
        let source = "get_enrichment_table_record!(\"prec_missing\", {\"k\": .k})";
        assert!(enrichment_tables_read(source, "prec_org_e").is_err());
        assert!(enrichment_tables_read("this is not vrl (", "prec_org_e").is_err());
    }

    fn compile_error(source: &str) -> String {
        match compile_vrl_function(source, "vrl_crate_test") {
            Ok(_) => panic!("{source} must not compile"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn rejects_environment_access() {
        let error = compile_error("get_env_var!(\"HOME\")");
        assert!(error.contains("call to undefined function"), "{error}");
    }

    #[test]
    fn rejects_network_functions_whatever_the_ssrf_flag() {
        for source in NETWORK_SOURCES {
            let error = compile_error(source);
            assert!(error.contains("call to undefined function"), "{error}");
        }
    }

    fn is_undefined_function(source: &str) -> bool {
        let external = vrl::prelude::state::ExternalEnv::default();
        let functions = vrl_stdlib_functions();
        let config = vrl::compiler::CompileConfig::default();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            vrl::compiler::compile_with_external(source, &functions, &external, config)
        }))
        .ok()
        .and_then(|res| res.err())
        .is_some_and(|e| {
            vrl::diagnostic::Formatter::new(source, e)
                .to_string()
                .contains("call to undefined function")
        })
    }

    #[test]
    fn rejects_network_and_host_functions() {
        let allowed: Vec<&str> = NETWORK_SOURCES
            .into_iter()
            .chain(HOST_SOURCES)
            .filter(|source| !is_undefined_function(source))
            .collect();
        assert!(allowed.is_empty(), "still callable: {allowed:?}");
    }

    #[test]
    fn rejects_host_file_arguments() {
        let dir = std::env::temp_dir().join(format!("vrl_crate_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let aliases = dir.join("aliases.json");
        std::fs::write(&aliases, r#"{"secret": "s3cr3t"}"#).unwrap();
        let psl = dir.join("psl.dat");
        std::fs::write(&psl, "com\n").unwrap();
        let sources = [
            format!(
                ".x = parse_groks!(.m, patterns: [\"%{{secret}}\"], alias_sources: [\"{}\"])",
                aliases.display()
            ),
            format!(".x = parse_etld!(\"a.b.com\", psl: \"{}\")", psl.display()),
        ];
        let allowed: Vec<String> = sources
            .into_iter()
            .filter(|source| {
                compile_vrl_function(source, "vrl_crate_test")
                    .map_or_else(|e| !e.to_string().contains("host files"), |_| true)
            })
            .collect();
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(allowed.is_empty(), "still reads host files: {allowed:?}");
    }

    #[test]
    fn keeps_file_free_uses_of_guarded_functions() {
        for source in [
            ".x = parse_groks!(.m, patterns: [\"%{WORD:w}\"])",
            ".x = parse_etld!(\"a.b.com\")",
            ".x = parse_json!(.m)",
        ] {
            assert!(
                compile_vrl_function(source, "vrl_crate_test").is_ok(),
                "{source}"
            );
        }
    }

    fn failure(reason: &str, aborted: bool) -> VrlFailure {
        VrlFailure {
            detail: format!("detail {reason}"),
            reason: reason.to_string(),
            aborted,
        }
    }

    fn run_rows(code: &str, inputs: &[&str]) -> VrlRunErrors {
        let program = compile_vrl_function(code, "vrl_crate_test").unwrap();
        let resolver = VRLResultResolver {
            program: program.program.clone(),
            fields: program.fields.clone(),
        };
        let mut runtime = init_vrl_runtime();
        let streams = vec!["s".to_string()];
        let mut errors = VrlRunErrors::default();
        for m in inputs {
            let row = json::json!({ "m": m });
            let (_, f) =
                apply_vrl_fn_checked(&mut runtime, &resolver, row, "vrl_crate_test", &streams);
            errors.record(f);
        }
        errors
    }

    #[test]
    fn run_errors_report_nothing_when_no_row_failed() {
        let mut errors = VrlRunErrors::default();
        errors.record(None);
        errors.record(None);
        assert_eq!(errors.message(), None);
    }

    #[test]
    fn run_errors_count_failed_rows_and_keep_first_error() {
        let mut errors = VrlRunErrors::default();
        errors.record(None);
        errors.record(Some(failure("first", false)));
        errors.record(Some(failure("second", false)));
        assert_eq!(
            errors.message().as_deref(),
            Some("Query function failed on 2 of 3 rows: first")
        );
    }

    #[test]
    fn run_errors_fail_every_row_of_a_whole_array_call() {
        let mut errors = VrlRunErrors::default();
        errors.record_rows(5, Some(failure("boom", false)));
        assert_eq!(
            errors.message().as_deref(),
            Some("Query function failed on 5 of 5 rows: boom")
        );
    }

    #[test]
    fn run_errors_ignore_an_empty_successful_array_call() {
        let mut errors = VrlRunErrors::default();
        errors.record_rows(0, None);
        assert_eq!(errors.message(), None);
    }

    #[test]
    fn run_errors_do_not_count_an_intentional_abort() {
        let mut errors = VrlRunErrors::default();
        errors.record(Some(failure("aborted", true)));
        assert_eq!(errors.message(), None);
    }

    #[test]
    fn apply_vrl_fn_flags_runtime_failure_on_only_the_bad_row() {
        let errors = run_rows(".x = parse_json!(.m)", &["{\"a\":1}", "not json"]);
        assert_eq!(
            errors.message().as_deref(),
            Some(
                "Query function failed on 1 of 2 rows: function call error for \"parse_json\" at (5:20): unable to parse json: expected ident at line 1 column 2"
            )
        );
    }

    #[test]
    fn apply_vrl_row_checked_drops_aborted_rows_only() {
        let program =
            compile_vrl_function("if .m == \"skip\" { abort }\n.", "vrl_crate_test").unwrap();
        let resolver = VRLResultResolver {
            program: program.program.clone(),
            fields: program.fields.clone(),
        };
        let mut runtime = init_vrl_runtime();
        let streams = vec!["s".to_string()];
        let kept: Vec<_> = ["skip", "keep", "skip", "keep"]
            .iter()
            .map(|m| json::json!({ "m": m }))
            .map(|row| apply_vrl_row_checked(&mut runtime, &resolver, row, "o", &streams).0)
            .filter(|v| !v.is_null())
            .collect();
        assert_eq!(kept, vec![json::json!({"m":"keep"}); 2]);

        let array = json::json!([{ "m": "skip" }]);
        let (out, _) = apply_vrl_row_checked(&mut runtime, &resolver, array.clone(), "o", &streams);
        assert_eq!(out, array);
    }

    #[test]
    fn apply_vrl_fn_does_not_flag_an_intentional_abort() {
        let errors = run_rows("if .m == \"skip\" { abort }\n.", &["skip", "keep"]);
        assert_eq!(errors.message(), None);
    }

    #[test]
    fn an_intentional_abort_is_not_counted_as_a_transform_failure() {
        let org = "vrl_abort_metric_org";
        let streams = vec!["abort_metric_stream".to_string()];
        let failed = || {
            metrics::INGEST_ERRORS
                .with_label_values(&[
                    org,
                    StreamType::Logs.as_str(),
                    &format!("{streams:?}"),
                    TRANSFORM_FAILED,
                ])
                .get()
        };
        let mut runtime = init_vrl_runtime();
        for (code, counted) in [("abort\n.", 0), (".x = parse_json!(.m)\n.", 1)] {
            let program = compile_vrl_function(code, org).unwrap();
            let resolver = VRLResultResolver {
                program: program.program,
                fields: program.fields,
            };
            let before = failed();
            let row = json::json!({ "m": "not json" });
            let (_, f) = apply_vrl_fn_checked(&mut runtime, &resolver, row, org, &streams);
            assert!(f.is_some(), "{code}");
            assert_eq!(failed() - before, counted, "{code}");
        }
    }

    #[test]
    fn json_ref_to_vrl_matches_owned_vrl_conversion() {
        let sample: json::Value = serde_json::from_str(
            r#"{
                "null": null,
                "bool": true,
                "neg": -42,
                "pos": 123456789012345,
                "u64_big": 18446744073709551615,
                "huge_pos_int": 123456789012345678901234567,
                "below_i64_min": -9223372036854775809,
                "float": 3.5,
                "str": "hello",
                "arr": [1, "two", { "nested": [false, null] }]
            }"#,
        )
        .unwrap();
        let converted = json_ref_to_vrl(&sample);
        assert_eq!(converted, vrl::value::Value::from(sample));
        assert_eq!(
            converted.get("huge_pos_int"),
            Some(&vrl::value::Value::from("123456789012345678901234567"))
        );
        assert_eq!(
            converted.get("below_i64_min"),
            Some(&vrl::value::Value::from("-9223372036854775809"))
        );
        assert_eq!(
            converted.get("u64_big"),
            Some(&vrl::value::Value::from(u64::MAX.to_string()))
        );
        assert_eq!(
            converted.get("float"),
            Some(&vrl::value::Value::Float(NotNan::new(3.5).unwrap()))
        );
    }

    #[test]
    fn vrl_batch_context_matches_single_shot_output_and_errors() {
        let org = "vrl_batch_ctx_org";
        let streams = vec!["events".to_string()];
        let source = r#"
            .org = %org_id
            .stream = %stream_name
            if .mode == "abort" { abort }
            if .mode == "fail" {
                .mutated_before_fail = true
                .parsed = parse_json!(.bad)
            }
            .
        "#;
        let compiled = compile_vrl_function(source, org).unwrap();
        let resolver = VRLResultResolver {
            program: compiled.program,
            fields: compiled.fields,
        };
        let rows = vec![
            json::json!({"mode": "ok", "n": 1}),
            json::json!({"mode": "fail", "bad": "not-json"}),
            json::json!({"mode": "abort", "n": 2}),
            json::json!({"mode": "ok", "n": 3}),
        ];

        let mut rt_single = init_vrl_runtime();
        let mut rt_batch = init_vrl_runtime();
        let mut ctx = VrlBatchContext::new(org, &streams[0]);
        for row in rows {
            let single =
                apply_vrl_fn_checked(&mut rt_single, &resolver, row.clone(), org, &streams);
            let batch = apply_vrl_fn_with_context(
                &mut rt_batch,
                &resolver,
                &mut ctx,
                row.clone(),
                org,
                &streams,
            );
            assert_eq!(batch, single);
            if batch.1.is_some() {
                assert_eq!(batch.0, row);
            }
        }
    }

    #[test]
    fn vrl_batch_context_isolates_metadata_and_secrets_mutations() {
        let org = "vrl_batch_iso_org";
        let streams = vec!["logs".to_string()];
        let source = r#"
            .seen_org = %org_id
            .seen_stream = %stream_name
            .seen_leaked = %leaked
            if .mutate == true {
                %org_id = "poisoned_org"
                %leaked = "should_not_leak"
            }
            .
        "#;
        let compiled = compile_vrl_function(source, org).unwrap();
        let resolver = VRLResultResolver {
            program: compiled.program,
            fields: compiled.fields,
        };
        let mut runtime = init_vrl_runtime();
        let mut ctx = VrlBatchContext::new(org, &streams[0]);

        let (first, err1) = apply_vrl_fn_with_context(
            &mut runtime,
            &resolver,
            &mut ctx,
            json::json!({"mutate": true}),
            org,
            &streams,
        );
        assert_eq!(err1, None);
        assert_eq!(first["seen_org"], org);

        let (second, err2) = apply_vrl_fn_with_context(
            &mut runtime,
            &resolver,
            &mut ctx,
            json::json!({"mutate": false}),
            org,
            &streams,
        );
        assert_eq!(err2, None);
        assert_eq!(second["seen_org"], org);
        assert_eq!(second["seen_stream"], "logs");
        assert_eq!(second["seen_leaked"], json::Value::Null);

        ctx.secrets.insert("logs", "poisoned_secret");
        ctx.secrets.insert("extra", "leaked_secret");
        ctx.reset_if_mutated();
        assert_eq!(ctx.secrets.get("logs").map(AsRef::as_ref), Some("logs"));
        assert_eq!(ctx.secrets.get("extra"), None);
    }
}
