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

use std::{io::Error, time::Instant};

use axum::{
    Json, http,
    response::{IntoResponse, Response as HttpResponse},
};
use config::{
    meta::{
        function::{
            FunctionList, RESULT_ARRAY, TestVRLResponse, Transform, VRLResult, VRLResultResolver,
        },
        pipeline::{PipelineDependencyItem, PipelineDependencyResponse},
    },
    utils::json::Value,
};
use db::{
    self,
    authz::{remove_ownership, set_ownership},
};
use transform::compile_vrl_function;

use crate::{
    authz::WriteCheck,
    common::meta::{
        authz::Authz,
        http::{ERROR_HEADER, HttpResponse as MetaHttpResponse, error_header_value},
    },
    http::map_error_to_http_response,
};

const FN_SUCCESS: &str = "Function saved successfully";
const FN_NOT_FOUND: &str = "Function not found";
const FN_ALREADY_EXIST: &str = "Function already exist";
const FN_NAME_MISMATCH: &str =
    "Function name in the request body must match the name in the URL; functions cannot be renamed";
const FN_IN_USE: &str =
    "Function is associated with streams, please remove association from streams before deleting:";
/// The width of the meta store's `key2` column, which holds the name.
const FN_NAME_MAX_LEN: usize = 256;
/// Static routes under `/functions/` that would shadow a function of the same name.
const FN_RESERVED_NAMES: [&str; 2] = ["bulk", "test"];
const FN_NAME_RULE: &str = "Function name must start with a letter or underscore and use only letters, numbers and underscores";

#[derive(Debug)]
pub enum FunctionDeleteError {
    NotFound,
    FunctionInUse(String),
    PipelineDependencies(String),
}

pub async fn save_function(org_id: String, func: Transform) -> Result<HttpResponse, Error> {
    save_function_checked(org_id, func, None).await
}

/// [`save_function`], running `check` after every check of its own and before the write.
pub async fn save_function_checked(
    org_id: String,
    mut func: Transform,
    check: Option<&dyn WriteCheck<Transform>>,
) -> Result<HttpResponse, Error> {
    if let Some(refusal) = fn_name_refusal(&func.name) {
        return Ok(MetaHttpResponse::bad_request(refusal));
    }
    if func.function.is_empty() {
        return Ok(MetaHttpResponse::bad_request(
            "Function body cannot be empty",
        ));
    }
    let func_trans_type = func.trans_type.unwrap_or(0);

    if let Some(_existing_fn) = check_existing_fn(&org_id, &func.name).await {
        Ok(MetaHttpResponse::bad_request(FN_ALREADY_EXIST))
    } else {
        // Only append "." for VRL functions, not JS
        if func_trans_type == 0 && !func.function.ends_with('.') {
            func.function = format!("{} \n .", func.function);
        }
        // Validate function based on type
        match func_trans_type {
            0 => {
                // VRL function
                if let Err(e) = compile_vrl_function(func.function.as_str(), &org_id) {
                    return Ok(MetaHttpResponse::bad_request(e));
                }
            }
            1 => {
                // JS function
                if let Err(e) = transform::js::compile_js_function(func.function.as_str(), &org_id)
                {
                    return Ok(MetaHttpResponse::bad_request(e));
                }
            }
            _ => {
                return Ok(MetaHttpResponse::bad_request(
                    "Invalid transform type. Use 0 for VRL or 1 for JS.",
                ));
            }
        }
        if let Some(check) = check
            && let Err(refused) = check.check(&func).await
        {
            return Ok(refused);
        }
        extract_num_args(&mut func);
        if let Err(error) = db::functions::set(&org_id, &func.name, &func).await {
            Ok(map_error_to_http_response(&error.into(), None))
        } else {
            set_ownership(&org_id, "functions", Authz::new(&func.name)).await;

            Ok(MetaHttpResponse::ok(FN_SUCCESS))
        }
    }
}

#[tracing::instrument(skip(org_id, function, trans_type))]
pub async fn test_run_function(
    org_id: &str,
    function: String,
    events: Vec<Value>,
    trans_type: Option<u8>,
) -> Result<HttpResponse, anyhow::Error> {
    // Auto-detect transform type if not provided
    let trans_type = trans_type
        .or_else(|| {
            // Simple heuristic: if function contains VRL-specific syntax, assume VRL
            // Otherwise, assume JS
            if function.contains('!')
                || function.trim().starts_with('.')
                || function.contains("parse_")
                || RESULT_ARRAY.is_match(&function)
            {
                Some(0) // VRL
            } else {
                Some(1) // JS
            }
        })
        .unwrap_or(0); // Default to VRL for backward compatibility

    match trans_type {
        0 => test_run_vrl_function(org_id, function, events).await,
        1 => test_run_js_function(org_id, function, events).await,
        _ => Ok(MetaHttpResponse::bad_request(
            "Invalid transform type. Use 0 for VRL or 1 for JS.",
        )),
    }
}

#[tracing::instrument(skip(org_id, function))]
async fn test_run_vrl_function(
    org_id: &str,
    mut function: String,
    events: Vec<Value>,
) -> Result<HttpResponse, anyhow::Error> {
    // Append a dot at the end of the function if it doesn't exist
    if !function.ends_with('.') {
        function = format!("{function} \n .");
    }

    let apply_over_hits = RESULT_ARRAY.is_match(&function);

    let runtime_config = match compile_vrl_function(&function, org_id) {
        Ok(program) => {
            let registry = program
                .config
                .get_custom::<vector_enrichment::TableRegistry>()
                .unwrap();
            registry.finish_load();
            program
        }
        Err(e) => {
            return Ok(MetaHttpResponse::bad_request(e));
        }
    };

    let mut runtime = transform::init_vrl_runtime();
    let fields = runtime_config.fields;
    let program = runtime_config.program;

    let mut transformed_events = vec![];
    if apply_over_hits {
        let (ret_val, err) = transform::apply_vrl_fn(
            &mut runtime,
            &VRLResultResolver {
                program: program.clone(),
                fields: fields.clone(),
            },
            Value::Array(events),
            org_id,
            &[String::new()],
        );

        if let Some(err) = err {
            return Ok(MetaHttpResponse::bad_request(err));
        }

        let Some(records) = ret_val.as_array() else {
            return Ok(MetaHttpResponse::bad_request(
                "the function must return an array",
            ));
        };
        records.iter().for_each(|record| match record {
            Value::Object(hit) => transformed_events.push(VRLResult::new(
                "",
                config::utils::flatten::flatten(Value::Object(hit.clone())).unwrap(),
            )),
            Value::Array(hits) => hits.iter().for_each(|hit| {
                if let Value::Object(hit) = hit {
                    transformed_events.push(VRLResult::new(
                        "",
                        config::utils::flatten::flatten(Value::Object(hit.clone())).unwrap(),
                    ))
                }
            }),
            _ => {}
        });
    } else {
        events.into_iter().for_each(|event| {
            let (ret_val, err) = transform::apply_vrl_fn(
                &mut runtime,
                &config::meta::function::VRLResultResolver {
                    program: program.clone(),
                    fields: fields.clone(),
                },
                event.clone(),
                org_id,
                &[String::new()],
            );
            if let Some(err) = err {
                transformed_events.push(VRLResult::new(&err, event));
                return;
            }

            let transform = if !ret_val.is_null() && ret_val.is_object() {
                config::utils::flatten::flatten(ret_val).unwrap_or("".into())
            } else {
                "".into()
            };
            transformed_events.push(VRLResult::new("", transform));
        });
    }

    let results = TestVRLResponse {
        results: transformed_events,
    };

    Ok(MetaHttpResponse::json(results))
}

#[tracing::instrument(skip(org_id, function))]
async fn test_run_js_function(
    org_id: &str,
    function: String,
    events: Vec<Value>,
) -> Result<HttpResponse, anyhow::Error> {
    let org_id = org_id.to_string();
    // Synchronous QuickJS evaluation must run off the HTTP worker thread so it cannot starve the
    // pool.
    match tokio::task::spawn_blocking(move || run_js_test(&org_id, &function, events)).await? {
        Ok(results) => Ok(MetaHttpResponse::json(TestVRLResponse { results })),
        Err(e) => Ok(MetaHttpResponse::bad_request(e)),
    }
}

fn run_js_test(org_id: &str, function: &str, events: Vec<Value>) -> Result<Vec<VRLResult>, String> {
    let apply_over_array = RESULT_ARRAY.is_match(function);

    let js_config =
        transform::js::compile_js_function(function, org_id).map_err(|e| e.to_string())?;

    let mut transformed_events = vec![];

    if apply_over_array {
        // #ResultArray# mode: apply function once over entire array
        let (ret_val, err) =
            transform::js::apply_js_fn(&js_config, Value::Array(events), org_id, &[String::new()]);

        if let Some(err) = err {
            transformed_events.push(VRLResult::new(&err, Value::Null));
        } else if ret_val.is_array() {
            // Result is an array - flatten each element
            let result_array = ret_val.as_array().unwrap();
            for item in result_array {
                let transform = if item.is_object() {
                    config::utils::flatten::flatten(item.clone()).unwrap_or("".into())
                } else {
                    item.clone()
                };
                transformed_events.push(VRLResult::new("", transform));
            }
        } else {
            // Result is not an array - return as single result
            let transform = if ret_val.is_object() {
                config::utils::flatten::flatten(ret_val).unwrap_or("".into())
            } else {
                ret_val
            };
            transformed_events.push(VRLResult::new("", transform));
        }
    } else {
        // Bound the whole request so a big batch can't tie up a thread for N x the per-eval limit.
        let deadline = Instant::now() + transform::js::exec_timeout();
        // Normal mode: apply function to each event
        for event in events {
            if Instant::now() >= deadline {
                transformed_events.push(VRLResult::new(
                    "Test aborted: exceeded the execution time limit",
                    event,
                ));
                continue;
            }
            let (ret_val, err) =
                transform::js::apply_js_fn(&js_config, event.clone(), org_id, &[String::new()]);

            if let Some(err) = err {
                transformed_events.push(VRLResult::new(&err, event));
            } else {
                let transform = if !ret_val.is_null() && ret_val.is_object() {
                    config::utils::flatten::flatten(ret_val).unwrap_or("".into())
                } else {
                    "".into()
                };
                transformed_events.push(VRLResult::new("", transform));
            }
        }
    }

    Ok(transformed_events)
}

#[tracing::instrument(skip(func))]
pub async fn update_function(
    org_id: &str,
    fn_name: &str,
    func: Transform,
) -> Result<HttpResponse, Error> {
    update_function_checked(org_id, fn_name, func, None).await
}

/// [`update_function`], running `check` after every check of its own and before the write.
pub async fn update_function_checked(
    org_id: &str,
    fn_name: &str,
    mut func: Transform,
    check: Option<&dyn WriteCheck<Transform>>,
) -> Result<HttpResponse, Error> {
    if func.name.is_empty() {
        return Ok(MetaHttpResponse::bad_request(
            "Function name cannot be empty",
        ));
    }
    if func.function.is_empty() {
        return Ok(MetaHttpResponse::bad_request(
            "Function body cannot be empty",
        ));
    }
    // Permission is checked on the URL name, so the write must land on that function.
    if func.name != fn_name {
        return Ok(MetaHttpResponse::bad_request(FN_NAME_MISMATCH));
    }

    let existing_fn = match check_existing_fn(org_id, fn_name).await {
        Some(function) => function,
        None => {
            return Ok(MetaHttpResponse::not_found(FN_NOT_FOUND));
        }
    };

    if func == existing_fn {
        let unchanged = config::meta::audit::AuditChange::default().if_changed(false);
        return Ok(unchanged.attach(MetaHttpResponse::json(func)));
    }

    // An explicit "transType": null deserialises to None, which the field default cannot cover.
    func.trans_type = Some(func.trans_type.unwrap_or(0));

    // Only append "." for VRL functions, not JS
    if func.trans_type == Some(0) && !func.function.ends_with('.') {
        func.function = format!("{} \n .", func.function);
    }
    // Validate function based on type
    match func.trans_type.unwrap_or(0) {
        0 => {
            // VRL function
            if let Err(e) = compile_vrl_function(&func.function, org_id) {
                return Ok(MetaHttpResponse::bad_request(e));
            }
        }
        1 => {
            // JS function
            if let Err(e) = transform::js::compile_js_function(&func.function, org_id) {
                return Ok(MetaHttpResponse::bad_request(e));
            }
        }
        _ => {
            return Ok(MetaHttpResponse::bad_request(
                "Invalid transform type. Use 0 for VRL or 1 for JS.",
            ));
        }
    }
    // Refused before the write: a persisted JS body survives into the next pipeline rebuild.
    if !func.is_vrl() {
        let dependencies = match get_dependencies(org_id, &func.name).await {
            Ok(dependencies) => dependencies,
            // Refuse rather than let an unreadable pipeline list wave JavaScript through.
            Err(e) => return Ok(MetaHttpResponse::internal_error(e)),
        };
        if let Some(message) = js_in_pipelines_refusal(&func, &dependencies) {
            return Ok(MetaHttpResponse::bad_request(message));
        }
    }
    if let Some(check) = check
        && let Err(refused) = check.check(&func).await
    {
        return Ok(refused);
    }
    extract_num_args(&mut func);
    if let Err(error) = db::functions::set(org_id, &func.name, &func).await {
        return Ok(map_error_to_http_response(&(error.into()), None));
    }

    // update associated pipelines
    if let Ok(associated_pipelines) = infra::pipeline::list_by_org(org_id).await {
        for pipeline in associated_pipelines {
            if !pipeline.contains_function(&func.name) {
                continue;
            }
            if let Err(e) = crate::pipeline::db::update(&pipeline, None).await {
                return Ok((
                    http::StatusCode::INTERNAL_SERVER_ERROR,
                    [(ERROR_HEADER, error_header_value(&e.to_string()))],
                    Json(MetaHttpResponse::message(
                        http::StatusCode::INTERNAL_SERVER_ERROR,
                        format!(
                            "Failed to update associated pipeline({}/{}): {}",
                            pipeline.id, pipeline.name, e
                        ),
                    )),
                )
                    .into_response());
            }
            #[cfg(feature = "enterprise")]
            audit::record_change(audit::Change {
                reason: Some(format!("function {} it uses changed", func.name)),
                ..audit::Change::new(
                    org_id,
                    config::meta::audit::ObjectType::Pipeline,
                    &pipeline.id,
                    config::meta::audit::ChangeAction::Update,
                )
            });
        }
    }

    Ok(MetaHttpResponse::ok(FN_SUCCESS))
}

pub async fn list_functions(
    org_id: String,
    permitted: Option<Vec<String>>,
) -> Result<HttpResponse, Error> {
    if let Ok(functions) = db::functions::list(&org_id).await {
        let mut result = Vec::new();
        for function in functions {
            if permitted.is_none()
                || permitted
                    .as_ref()
                    .unwrap()
                    .contains(&format!("function:{}", function.name))
                || permitted
                    .as_ref()
                    .unwrap()
                    .contains(&format!("function:_all_{org_id}"))
            {
                result.push(function);
            }
        }

        Ok(MetaHttpResponse::json(FunctionList { list: result }))
    } else {
        Ok(MetaHttpResponse::json(FunctionList { list: vec![] }))
    }
}

pub async fn delete_function(org_id: &str, fn_name: &str) -> Result<(), FunctionDeleteError> {
    let existing_fn = match check_existing_fn(org_id, fn_name).await {
        Some(function) => function,
        None => {
            return Err(FunctionDeleteError::NotFound);
        }
    };
    // TODO(taiming): Function Stream Association to be deprecated starting v0.13.1.
    // remove this check after migrating functions to its dedicated table
    if let Some(val) = existing_fn.streams
        && !val.is_empty()
    {
        let names = val
            .iter()
            .filter_map(|stream| {
                if !stream.is_removed {
                    Some(stream.stream.to_owned())
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(", ");
        if !names.is_empty() {
            return Err(FunctionDeleteError::FunctionInUse(format!(
                "{FN_IN_USE} {names}"
            )));
        }
    }
    // Unchanged from before this guard existed: an unreadable list must not block a delete.
    let pipeline_dep = get_dependencies(org_id, fn_name).await.unwrap_or_default();
    if !pipeline_dep.is_empty() {
        let pipeline_data =
            serde_json::to_string(&pipeline_dep).unwrap_or_else(|_| "[]".to_string());
        return Err(FunctionDeleteError::PipelineDependencies(format!(
            "Warning: Function '{}' has {} pipeline dependencies. Please remove these pipelines first: {}",
            fn_name,
            pipeline_dep.len(),
            pipeline_data
        )));
    }
    let result = db::functions::delete(org_id, fn_name).await;
    match result {
        Ok(_) => {
            remove_ownership(org_id, "functions", Authz::new(fn_name)).await;
            Ok(())
        }
        Err(_) => Err(FunctionDeleteError::NotFound),
    }
}

pub async fn get_pipeline_dependencies(
    org_id: &str,
    func_name: &str,
) -> Result<HttpResponse, Error> {
    let list = get_dependencies(org_id, func_name)
        .await
        .unwrap_or_default();
    Ok(MetaHttpResponse::json(PipelineDependencyResponse { list }))
}

pub(crate) async fn get_dependencies(
    org_id: &str,
    func_name: &str,
) -> Result<Vec<PipelineDependencyItem>, infra::errors::Error> {
    let mut pipelines = infra::pipeline::list_by_org_fully_decoded(org_id).await?;
    pipelines.retain(|pl| pl.contains_function(func_name));
    Ok(pipelines
        .into_iter()
        .map(|pl| PipelineDependencyItem {
            id: pl.id,
            name: pl.name,
        })
        .collect())
}

/// Why a function the given pipelines use cannot become JavaScript, if it cannot. [pure]
fn js_in_pipelines_refusal(
    func: &Transform,
    dependencies: &[PipelineDependencyItem],
) -> Option<String> {
    if func.is_vrl() || dependencies.is_empty() {
        return None;
    }
    let names = dependencies
        .iter()
        .map(|pipeline| pipeline.name.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "Pipelines run VRL only, so '{}' cannot become a JavaScript function while pipeline(s) {} use it. Remove it from them first.",
        func.name, names
    ))
}

/// Why a new function cannot take `name`, if it cannot. [pure]
fn fn_name_refusal(name: &str) -> Option<String> {
    if name.is_empty() {
        return Some("Function name cannot be empty".to_string());
    }
    // The UI's rule: the permission check reads the raw URL path, so other characters can miss the
    // grant.
    let mut chars = name.chars();
    let starts_well = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    if !starts_well || !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Some(FN_NAME_RULE.to_string());
    }
    if FN_RESERVED_NAMES.contains(&name) {
        return Some(format!("Function name '{name}' is reserved"));
    }
    if name.chars().count() > FN_NAME_MAX_LEN {
        return Some(format!(
            "Function name must be at most {FN_NAME_MAX_LEN} characters"
        ));
    }
    None
}

fn extract_num_args(func: &mut Transform) {
    // For both VRL (0) and JS (1), extract from params field
    // JS doesn't use Lua-style function(args) syntax
    let params = func.params.to_owned();
    if params.trim().is_empty() {
        func.num_args = 0;
    } else {
        func.num_args = params
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .count() as u8;
    }
}

async fn check_existing_fn(org_id: &str, fn_name: &str) -> Option<Transform> {
    (db::functions::get(org_id, fn_name).await).ok()
}

#[cfg(test)]
mod tests {
    use config::meta::{function::StreamOrder, stream::StreamType};

    use super::*;

    #[tokio::test]
    async fn test_functions() {
        // Test JavaScript function in _meta org (only org where JS is allowed)
        let mut trans = Transform {
            function: "row.square = row.Year * row.Year;".to_owned(),
            name: "dummyfn".to_owned(),
            params: "row".to_owned(),
            streams: None,
            num_args: 0,
            trans_type: Some(1), // JS function
        };

        let mut vrl_trans = Transform {
            name: "vrl_trans".to_owned(),
            function: ". = parse_aws_vpc_flow_log!(row.message) \n .".to_owned(),
            trans_type: Some(0), // VRL function
            params: "row".to_owned(),
            num_args: 0,
            streams: Some(vec![StreamOrder {
                stream: "test".to_owned(),
                stream_type: StreamType::Logs,
                order: 0,
                is_removed: false,
                apply_before_flattening: false,
            }]),
        };

        extract_num_args(&mut trans);
        extract_num_args(&mut vrl_trans);
        assert_eq!(trans.num_args, 1);
        assert_eq!(vrl_trans.num_args, 1);

        assert_eq!(trans.num_args, 1);

        // Use _meta org for JavaScript function (restriction)
        let res = save_function("_meta".to_string(), trans).await;
        assert!(res.is_ok());

        let list_resp = list_functions("_meta".to_string(), None).await;
        assert!(list_resp.is_ok());

        assert!(delete_function("_meta", "dummyfn").await.is_ok());
    }

    #[tokio::test]
    async fn validate_test_function_processing() {
        use http_body_util::BodyExt;
        use serde_json::json;

        let org_id = "test_org";
        let function = r#"
        . = {
            "new_field": "new_value",
            "nested": {
                "key": 42
            }
        }
        .
    "#
        .to_string();

        let events = vec![json!({
            "original_field": "original_value"
        })];

        let response = test_run_function(org_id, function, events, Some(0))
            .await
            .unwrap(); // VRL function
        assert_eq!(response.status(), http::StatusCode::OK);

        let body_bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body: TestVRLResponse = serde_json::from_slice(&body_bytes).unwrap();

        // Validate transformed events
        assert_eq!(body.results.len(), 1);
        assert_eq!(body.results[0].message, "");
        assert_eq!(
            body.results[0].event,
            json! {{"nested_key":42,"new_field":"new_value"}}
        );
    }

    #[tokio::test]
    async fn test_result_array_vrl_returning_a_non_array_is_a_bad_request() {
        let function = "#ResultArray#\n. = {\"a\": 1}\n.".to_string();
        let events = vec![serde_json::json!({"b": 2})];
        let response = test_run_function("test_org", function, events, Some(0))
            .await
            .unwrap();
        assert_eq!(response.status(), http::StatusCode::BAD_REQUEST);
        let body = http_body_util::BodyExt::collect(response.into_body())
            .await
            .unwrap()
            .to_bytes();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("the function must return an array"), "{body}");
    }

    #[tokio::test]
    async fn test_js_function_allowed_in_meta_org() {
        use serde_json::json;

        let org_id = "_meta";
        let function = "function transform(row) { row.processed = true; return row; }".to_string();
        let events = vec![json!({"field": "value"})];
        let trans_type = Some(1); // JavaScript

        let response = test_run_function(org_id, function, events, trans_type)
            .await
            .unwrap();

        // JavaScript functions should be allowed in _meta org
        assert_eq!(response.status(), http::StatusCode::OK);
    }

    #[tokio::test]
    async fn test_save_js_function_allowed_in_meta_org() {
        let org_id = "_meta";
        let function = Transform {
            name: "test_js_fn".to_owned(),
            function: "function transform(row) { return row; }".to_owned(),
            params: "row".to_owned(),
            trans_type: Some(1), // JavaScript
            num_args: 1,
            streams: None,
        };

        let response = save_function(org_id.to_string(), function).await;

        // JavaScript functions should be allowed in _meta org
        assert!(response.is_ok());
        let resp = response.unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);

        // Clean up
        let _ = delete_function(org_id, "test_js_fn").await;
    }

    #[tokio::test]
    async fn test_vrl_function_allowed_in_all_orgs() {
        use serde_json::json;

        // Test VRL in regular org
        let org_id = "default";
        let function = ". = {\"processed\": true}".to_string();
        let events = vec![json!({"field": "value"})];
        let trans_type = Some(0); // VRL

        let response = test_run_function(org_id, function.clone(), events.clone(), trans_type)
            .await
            .unwrap();

        assert_eq!(response.status(), http::StatusCode::OK);

        // Test VRL in _meta org
        let meta_response = test_run_function("_meta", function, events, trans_type)
            .await
            .unwrap();

        assert_eq!(meta_response.status(), http::StatusCode::OK);
    }

    struct Unreached;

    #[async_trait::async_trait]
    impl crate::authz::WriteCheck<Transform> for Unreached {
        async fn check(&self, _: &Transform) -> Result<(), axum::response::Response> {
            panic!("the write check must run only after every check of the save's own");
        }
    }

    #[tokio::test]
    async fn the_save_s_own_errors_answer_before_the_write_check() {
        let empty = Transform {
            name: "write_check_fn".to_string(),
            function: String::new(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(0),
            streams: None,
        };
        let saved = save_function_checked(
            "write_check_org".to_string(),
            empty.clone(),
            Some(&Unreached),
        )
        .await
        .unwrap();
        assert_eq!(saved.status(), http::StatusCode::BAD_REQUEST);
        let updated =
            update_function_checked("write_check_org", "write_check_fn", empty, Some(&Unreached))
                .await
                .unwrap();
        assert_eq!(updated.status(), http::StatusCode::BAD_REQUEST);
    }

    async fn stored_vrl_function(org: &str, name: &str) -> Transform {
        let func = Transform {
            name: name.to_string(),
            function: ".a = 1".to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(0),
            streams: None,
        };
        let saved = save_function(org.to_string(), func.clone()).await.unwrap();
        assert_eq!(saved.status(), http::StatusCode::OK);
        func
    }

    fn transform_of_type(trans_type: u8) -> Transform {
        Transform {
            name: "referenced_fn".to_string(),
            function: "row.a = 1;".to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(trans_type),
            streams: None,
        }
    }

    fn dependency(name: &str) -> PipelineDependencyItem {
        PipelineDependencyItem {
            id: format!("{name}_id"),
            name: name.to_string(),
        }
    }

    #[test]
    fn a_js_function_is_refused_only_while_pipelines_use_it() {
        let cases = [
            (1, vec![], None),
            (0, vec![dependency("pl_a")], None),
            (
                1,
                vec![dependency("pl_a")],
                Some(
                    "'referenced_fn' cannot become a JavaScript function while pipeline(s) pl_a use it",
                ),
            ),
            (
                1,
                vec![dependency("pl_a"), dependency("pl_b")],
                Some("while pipeline(s) pl_a, pl_b use it"),
            ),
            // Only VRL is allowed through, so a type this endpoint does not know stays out too.
            (
                2,
                vec![dependency("pl_a")],
                Some(
                    "'referenced_fn' cannot become a JavaScript function while pipeline(s) pl_a use it",
                ),
            ),
        ];
        for (trans_type, dependencies, expected) in cases {
            let refusal = js_in_pipelines_refusal(&transform_of_type(trans_type), &dependencies);
            match expected {
                None => assert_eq!(refusal, None, "trans_type {trans_type}"),
                Some(names) => {
                    let message = refusal.expect("a refusal");
                    assert!(message.starts_with("Pipelines run VRL only,"), "{message}");
                    assert!(message.contains(names), "{message}");
                }
            }
        }
    }

    #[tokio::test]
    async fn a_js_switch_is_allowed_when_no_pipeline_uses_the_function() {
        let org = "js_switch_allowed_org";
        let name = "unreferenced_fn";
        infra::db::create_table().await.unwrap();
        infra::pipeline::init().await.unwrap();
        stored_vrl_function(org, name).await;

        let as_js = Transform {
            name: name.to_string(),
            function: "row.a = 1;".to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(1),
            streams: None,
        };
        #[cfg(feature = "enterprise")]
        let capture = audit::capture_changes();
        let updated = update_function(org, name, as_js).await.unwrap();
        assert_eq!(updated.status(), http::StatusCode::OK);
        #[cfg(feature = "enterprise")]
        assert!(
            capture.take().is_empty(),
            "no pipeline uses it, so none is re-saved"
        );
        assert_eq!(
            db::functions::get(org, name).await.unwrap().trans_type,
            Some(1)
        );

        assert!(delete_function(org, name).await.is_ok());
    }

    #[tokio::test]
    async fn a_name_its_own_url_or_query_cannot_use_is_refused_and_not_stored() {
        use http_body_util::BodyExt;

        let org = "fn_bad_name_org";
        infra::db::create_table().await.unwrap();
        let too_long = "f".repeat(257);
        let cases = [
            ("trav/../victim", FN_NAME_RULE),
            ("del/me2", FN_NAME_RULE),
            ("a@b", FN_NAME_RULE),
            ("my-func", FN_NAME_RULE),
            ("..", FN_NAME_RULE),
            ("1fn", FN_NAME_RULE),
            ("bulk", "Function name 'bulk' is reserved"),
            ("test", "Function name 'test' is reserved"),
            (
                too_long.as_str(),
                "Function name must be at most 256 characters",
            ),
        ];
        for (name, message) in cases {
            let func = Transform {
                name: name.to_string(),
                function: ".a = 1".to_string(),
                params: "row".to_string(),
                num_args: 1,
                trans_type: Some(0),
                streams: None,
            };
            let saved = save_function(org.to_string(), func).await.unwrap();
            assert_eq!(saved.status(), http::StatusCode::BAD_REQUEST, "{name}");
            let body = saved.into_body().collect().await.unwrap().to_bytes();
            let body = String::from_utf8_lossy(&body);
            assert!(body.contains(message), "{name}: {body}");
            assert!(db::functions::get(org, name).await.is_err(), "{name}");
        }

        stored_vrl_function(org, &"f".repeat(256)).await;
        assert!(delete_function(org, &"f".repeat(256)).await.is_ok());
    }

    #[tokio::test]
    async fn a_save_of_the_same_function_marks_its_request_unchanged() {
        let (org, name) = ("fn_resave_org", "resave_fn");
        infra::db::create_table().await.unwrap();
        infra::pipeline::init().await.unwrap();
        let stored = stored_vrl_function(org, name).await;
        let edited = Transform {
            function: ".b = 2".to_string(),
            ..stored
        };
        let first = update_function(org, name, edited).await.unwrap();
        let resaved = db::functions::get(org, name).await.unwrap();
        let second = update_function(org, name, resaved).await.unwrap();
        assert!(delete_function(org, name).await.is_ok());
        let unchanged = [first, second].map(|resp| {
            assert_eq!(resp.status(), http::StatusCode::OK);
            let mark = resp.extensions().get::<config::meta::audit::AuditChange>();
            mark.is_some_and(|mark| mark.unchanged)
        });
        assert_eq!(unchanged, [false, true]);
    }

    #[tokio::test]
    async fn an_update_naming_another_function_writes_nothing() {
        let org = "fn_rename_org";
        infra::db::create_table().await.unwrap();
        infra::pipeline::init().await.unwrap();
        stored_vrl_function(org, "fn_a").await;
        let fn_b = stored_vrl_function(org, "fn_b").await;
        let fn_b_stored = db::functions::get(org, "fn_b").await.unwrap().function;

        for target in ["fn_b", "fn_new"] {
            let body = Transform {
                name: target.to_string(),
                function: ".overwritten = 1".to_string(),
                ..fn_b.clone()
            };
            let updated = update_function(org, "fn_a", body).await.unwrap();
            assert_eq!(updated.status(), http::StatusCode::BAD_REQUEST, "{target}");
        }
        assert_eq!(
            db::functions::get(org, "fn_b").await.unwrap().function,
            fn_b_stored
        );
        assert!(db::functions::get(org, "fn_new").await.is_err());

        for name in ["fn_a", "fn_b"] {
            assert!(delete_function(org, name).await.is_ok());
        }
    }
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_update_records_each_pipeline_it_re_saves() {
        use config::meta::{
            pipeline::{
                Pipeline, PipelineKind,
                components::{Edge, FunctionParams, Node, NodeData, PipelineSource},
            },
            stream::StreamParams,
        };

        let org = &format!("fn_cascade_{}", config::utils::time::now_micros());
        infra::db::create_table().await.unwrap();
        infra::pipeline::init().await.unwrap();
        let func = stored_vrl_function(org, "tag").await;
        let source = StreamParams::new(org, "src", StreamType::Logs);
        let node = |id: &str, data| Node::new(id.into(), data, 0.0, 0.0, "default".into());
        let uses_tag = NodeData::Function(FunctionParams {
            name: "tag".to_string(),
            after_flatten: false,
            num_args: 0,
            raw_fn: None,
        });
        let pipeline = Pipeline {
            id: format!("{org}_pl"),
            version: 1,
            enabled: true,
            org: org.to_string(),
            name: "uses_tag".to_string(),
            description: String::new(),
            source: PipelineSource::Realtime(source.clone()),
            nodes: vec![node("src", NodeData::Stream(source)), node("fn", uses_tag)],
            edges: vec![Edge::new("src".into(), "fn".into())],
            kind: PipelineKind::User,
        };
        infra::pipeline::put(&pipeline).await.unwrap();

        let capture = audit::capture_changes();
        let body = Transform {
            function: ".b = 2".to_string(),
            ..func
        };
        let updated = update_function(org, "tag", body).await.unwrap();
        assert_eq!(updated.status(), http::StatusCode::OK);
        let rows: Vec<_> = capture.take().into_iter().map(|row| row.v2).collect();
        let got: Vec<_> = rows
            .iter()
            .map(|r| (r.object_type.as_deref(), r.object_id.as_deref(), r.action))
            .collect();
        let update = Some(config::meta::audit::ChangeAction::Update);
        assert_eq!(
            got,
            [(Some("pipeline"), Some(pipeline.id.as_str()), update)]
        );
        let reason = rows[0].reason.as_deref();
        assert_eq!(reason, Some("function tag it uses changed"));
    }
}
