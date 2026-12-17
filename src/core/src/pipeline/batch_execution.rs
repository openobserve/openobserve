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
use std::hash::{Hash, Hasher};
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock as Lazy,
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow};
use async_trait::async_trait;
use chrono::Utc;
#[cfg(feature = "enterprise")]
use config::meta::{destinations::Module, pipeline::components::WorkflowDestination};
use config::{
    meta::{
        function::{Transform, VRLResultResolver},
        pipeline::{Pipeline, PipelineKind, components::NodeData, is_forbidden_destination},
        self_reporting::error::{ErrorData, ErrorSource, NodeErrors, PipelineError},
        stream::{StreamParams, StreamType},
    },
    metrics,
    stats::MemorySize,
    utils::{
        flatten,
        json::{self, Value, get_string_value},
        schema::format_stream_name,
    },
};
use futures::future::try_join_all;
use infra::table::workflows::Workflow;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::pipeline::pipeline_wal_writer::get_pipeline_wal_writer;
use proto::cluster_rpc;
#[cfg(feature = "enterprise")]
use tokio::sync::Mutex;
use tokio::sync::mpsc::{Receiver, Sender, channel};
use tokio_util::sync::CancellationToken;
use transform::{
    QUERY_FUNCTIONS, apply_vrl_fn_checked, compile_vrl_function,
    js::{JSRuntimeConfig, apply_js_fn, compile_js_function},
};
use usage_reporting::publish_error;

use crate::alerts::{ConditionExt, ConditionGroupExt};

/// Largest destination response body echoed back into node outputs and errors.
#[cfg(any(feature = "enterprise", test))]
const DESTINATION_BODY_ECHO_LIMIT: usize = 4096;

// Global batch buffer for accumulating remote stream records
#[cfg(feature = "enterprise")]
#[derive(Debug)]
struct BatchBuffer {
    records: Vec<json::Value>,
    total_bytes: usize,
    last_write: Instant,
}

/// Only the Test path sets `suppress_destinations` and only the hook worker sets `cancel`.
#[derive(Default, Clone)]
pub struct WorkflowRunOptions {
    /// Destination nodes report the routing they resolved instead of dispatching.
    pub suppress_destinations: bool,
    /// A failed HTTP step reports its status only, never the peer's body.
    pub status_only_http_errors: bool,
    pub cancel: Option<CancellationToken>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunCancelled;

impl std::fmt::Display for RunCancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "workflow run cancelled")
    }
}

impl std::error::Error for RunCancelled {}

#[derive(Default)]
pub struct WorkflowResult {
    pub stream_details: HashMap<StreamParams, Vec<(usize, Value)>>,
    pub errors: HashMap<String, NodeErrors>,
    pub inputs: HashMap<String, Vec<Value>>,
    pub outputs: HashMap<String, Vec<Value>>,
}

enum NodeTaskOutput {
    Node(Result<()>),
    Results(HashMap<StreamParams, Vec<(usize, Value)>>),
    Errors(Option<PipelineError>),
    Inputs(HashMap<String, Vec<Value>>),
    Outputs(HashMap<String, Vec<Value>>),
}

#[cfg(feature = "enterprise")]
fn eval_sampling_key(record: &json::Value, idx: usize) -> String {
    record
        .get("span_id")
        .and_then(|v| v.as_str())
        .or_else(|| record.get("trace_id").and_then(|v| v.as_str()))
        .map(str::to_owned)
        .unwrap_or_else(|| idx.to_string())
}

#[cfg(feature = "enterprise")]
fn should_sample_eval_record(record: &json::Value, idx: usize, sampling_rate: f64) -> bool {
    if sampling_rate >= 1.0 {
        return true;
    }
    if sampling_rate <= 0.0 || sampling_rate.is_nan() {
        return false;
    }

    let sample_key = eval_sampling_key(record, idx);

    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    sample_key.hash(&mut hasher);
    let bucket = hasher.finish() as f64 / u64::MAX as f64;
    bucket < sampling_rate
}

#[cfg(feature = "enterprise")]
impl BatchBuffer {
    fn new() -> Self {
        Self {
            records: Vec::new(),
            total_bytes: 0,
            last_write: Instant::now(),
        }
    }

    fn add_records(&mut self, new_records: Vec<json::Value>) {
        for record in new_records {
            self.total_bytes += record.to_string().len();
            self.records.push(record);
        }
    }

    fn should_flush(&self) -> bool {
        const MAX_BATCH_SIZE: usize = 50; // Flush after 50 records
        const MAX_BATCH_BYTES: usize = 32 * 1024; // Or 32KB
        const MAX_BATCH_TIME_MS: u64 = 5000; // Or 5 seconds

        self.records.len() >= MAX_BATCH_SIZE
            || self.total_bytes >= MAX_BATCH_BYTES
            || self.last_write.elapsed() >= Duration::from_millis(MAX_BATCH_TIME_MS)
    }

    fn take_records(&mut self) -> Vec<json::Value> {
        self.last_write = Instant::now();
        self.total_bytes = 0;
        std::mem::take(&mut self.records)
    }
}

#[cfg(feature = "enterprise")]
static BATCH_BUFFERS: Lazy<Mutex<HashMap<String, BatchBuffer>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

static DYNAMIC_STREAM_NAME_PATTERN: Lazy<regex::Regex> =
    Lazy::new(|| regex::Regex::new(r"\{([^}]+)\}").unwrap());

/// Enum to represent compiled function runtime (VRL or JS)
#[derive(Clone, Debug)]
pub enum CompiledFunctionRuntime {
    VRL(Box<VRLResultResolver>, bool), // (resolver, is_result_array)
    JS(JSRuntimeConfig, bool),         // (js_config, is_result_array)
}

impl MemorySize for CompiledFunctionRuntime {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<CompiledFunctionRuntime>()
            + match self {
                CompiledFunctionRuntime::VRL(vrl_result_resolver, _) => {
                    vrl_result_resolver.mem_size()
                }
                CompiledFunctionRuntime::JS(js_config, _) => js_config.mem_size(),
            }
    }
}

#[async_trait]
pub trait PipelineExt: Sync + Send + 'static {
    /// Registers the function of all the FunctionNode of this pipeline once for execution.
    /// Returns a map of node_id -> CompiledFunctionRuntime for quick lookup
    async fn register_functions(&self) -> Result<HashMap<String, CompiledFunctionRuntime>>;
}

#[async_trait]
impl PipelineExt for Pipeline {
    async fn register_functions(&self) -> Result<HashMap<String, CompiledFunctionRuntime>> {
        let mut function_map = HashMap::new();
        for node in &self.nodes {
            if let NodeData::Function(func_params) = &node.data {
                let transform = get_transforms(&self.org, &func_params.name).await?;

                // Check if function is JS or VRL
                let compiled_runtime = if transform.is_js() {
                    // Compile JS function
                    let js_config = compile_js_function(&transform.function, &self.org)?;
                    CompiledFunctionRuntime::JS(js_config, transform.is_result_array_js())
                } else {
                    // Compile VRL function (default)
                    let vrl_runtime_config = compile_vrl_function(&transform.function, &self.org)?;
                    let registry = vrl_runtime_config
                        .config
                        .get_custom::<vector_enrichment::TableRegistry>()
                        .unwrap();
                    registry.finish_load();
                    CompiledFunctionRuntime::VRL(
                        Box::new(VRLResultResolver {
                            program: vrl_runtime_config.program,
                            fields: vrl_runtime_config.fields,
                        }),
                        transform.is_result_array_vrl(),
                    )
                };

                function_map.insert(node.get_node_id(), compiled_runtime);
            }
        }
        Ok(function_map)
    }
}

// TODO YJDOc2: following is almost exact copy of above, and actually
// only needs nodes and org_id to create the ret. Refactor in a separate PR
// as a util fn instead of a trait
#[async_trait]
impl PipelineExt for Workflow {
    async fn register_functions(&self) -> Result<HashMap<String, CompiledFunctionRuntime>> {
        let mut function_map = HashMap::new();
        for node in &self.nodes {
            if let NodeData::Function(func_params) = &node.data {
                // this can be the case where there is dummy node for fn in draft stage
                let (func, res_array) = if func_params.name.is_empty() {
                    // if there is a raw fn provided, then we use that as the fn
                    if let Some(raw) = func_params.raw_fn.as_ref() {
                        (
                            raw.to_owned(),
                            config::meta::function::RESULT_ARRAY.is_match(raw),
                        )
                    } else {
                        // if no fn name and no raw fn, then we cannot do anything, just skip
                        continue;
                    }
                } else {
                    // there is a fn name, so ue that fn
                    let transform = get_transforms(&self.org_id, &func_params.name).await?;
                    // Otherwise the body hits compile_js_function as an opaque syntax error.
                    if !transform.is_js() {
                        return Err(anyhow!(
                            "Only JavaScript functions can be used in workflows. Function '{}' is not a JavaScript function. Please use JS functions instead.",
                            func_params.name
                        ));
                    }
                    let res_arr = transform.is_result_array_js();
                    (transform.function, res_arr)
                };

                let js_config = compile_js_function(&func, &self.org_id)?;
                let compiled_runtime = CompiledFunctionRuntime::JS(js_config, res_array);

                function_map.insert(node.get_node_id(), compiled_runtime);
            }
        }
        Ok(function_map)
    }
}

#[derive(Debug, Clone)]
pub struct ExecutablePipeline {
    pub id: String,
    pub version: i32,
    name: String,
    is_realtime: bool,
    source_node_id: String,
    sorted_nodes: Vec<String>,
    function_map: HashMap<String, CompiledFunctionRuntime>,
    node_map: HashMap<String, ExecutableNode>,
    /// Parallel to `node_map`: per node, the targets grouped by the `source_handle` they
    /// leave from. Kept out of `ExecutableNode.children` because that must stay the full
    /// handle-blind fan-out that topological sort and the leaf checks depend on.
    handle_children: HashMap<String, Vec<(String, Vec<String>)>>,
    pub kind: PipelineKind,
}

impl MemorySize for ExecutablePipeline {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ExecutablePipeline>()
            + self.id.mem_size()
            + self.name.mem_size()
            + self.is_realtime.mem_size()
            + self.source_node_id.mem_size()
            + self.sorted_nodes.mem_size()
            + self.function_map.mem_size()
            + self.node_map.mem_size()
            + self.handle_children.mem_size()
    }
}

#[derive(Debug, Clone)]
pub struct ExecutableNode {
    id: String,
    node_data: NodeData,
    children: Vec<String>,
    is_disabled: bool,
}

impl MemorySize for ExecutableNode {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ExecutableNode>()
            + self.id.mem_size()
            + self.node_data.mem_size()
            + self.children.mem_size()
            + self.is_disabled.mem_size()
    }
}

impl ExecutablePipeline {
    pub fn contains_llm_evaluation_node(&self) -> bool {
        self.node_map
            .values()
            .any(|node| matches!(node.node_data, NodeData::LlmEvaluation(_)))
    }

    pub async fn new(pipeline: &Pipeline) -> Result<Self> {
        match Self::compile(pipeline).await {
            Ok(exec_pl) => Ok(exec_pl),
            Err((report, e)) => {
                if let Some(report) = report {
                    let pipeline_error = PipelineError {
                        pipeline_id: pipeline.id.to_string(),
                        pipeline_name: pipeline.name.to_string(),
                        error: Some(report),
                        node_errors: HashMap::new(),
                    };
                    publish_error(ErrorData {
                        _timestamp: Utc::now().timestamp_micros(),
                        stream_params: pipeline.get_source_stream_params(),
                        error_source: ErrorSource::Pipeline(pipeline_error),
                    })
                    .await;
                }
                Err(e)
            }
        }
    }

    /// [`Self::new`] without publishing its init error, for a caller that reports its own.
    pub async fn new_unreported(pipeline: &Pipeline) -> Result<Self> {
        Self::compile(pipeline).await.map_err(|(_, e)| e)
    }

    /// Compiles a pipeline; an error carries the init error text to report, if any.
    async fn compile(pipeline: &Pipeline) -> Result<Self, (Option<String>, anyhow::Error)> {
        // No report here: its stream params would name the other org.
        if let Some(refusal) = pipeline.cross_org_refusal() {
            return Err((None, anyhow!("Init error: {refusal}")));
        }
        let node_map: HashMap<String, ExecutableNode> = pipeline
            .nodes
            .iter()
            .map(|node| {
                (
                    node.get_node_id(),
                    ExecutableNode {
                        id: node.get_node_id(),
                        node_data: node.get_node_data(),
                        children: pipeline
                            .edges
                            .iter()
                            .filter(|edge| edge.source == node.id)
                            .map(|edge| edge.target.clone())
                            .collect(),
                        is_disabled: false, // for pipelines, we do not support disabling nodes
                    },
                )
            })
            .collect();
        // every batch enters here, and get_source_stream_params reads this node as the source
        let source_node_id = pipeline.nodes.first().map(|node| node.get_node_id());
        let Some(source_node_id) = source_node_id.filter(|id| {
            node_map.get(id).is_some_and(|node| {
                matches!(node.node_data, NodeData::Stream(_) | NodeData::Query(_))
            })
        }) else {
            let error = "Init error: the first node must be the source, a StreamNode or QueryNode"
                .to_string();
            return Err((Some(error.clone()), anyhow!(error)));
        };

        let function_map = pipeline.register_functions().await.map_err(|e| {
            (
                Some(format!("Init error: failed to compile function: {e}")),
                e,
            )
        })?;
        let sorted_nodes = topological_sort(&node_map).map_err(|e| {
            (
                Some("Init error: failed to sort pipeline nodes for execution".to_string()),
                e,
            )
        })?;
        let unreachable = pipeline.unreachable_nodes();
        if !unreachable.is_empty() {
            log::warn!(
                "[Pipeline] {}/{}: nodes {unreachable:?} are not reachable from the source node {source_node_id} and get no records",
                pipeline.org,
                pipeline.id
            );
        }

        Ok(Self {
            id: pipeline.id.to_string(),
            version: pipeline.version,
            name: pipeline.name.to_string(),
            is_realtime: pipeline.source.is_realtime(),
            source_node_id,
            node_map,
            sorted_nodes,
            function_map,
            handle_children: HashMap::new(), // pipelines have no output handles
            kind: pipeline.kind.clone(),
        })
    }

    pub async fn new_from_workflow(workflow: &Workflow) -> Result<Self> {
        let node_map = workflow
            .nodes
            .iter()
            .map(|node| {
                (
                    node.get_node_id(),
                    ExecutableNode {
                        id: node.get_node_id(),
                        node_data: node.get_node_data(),
                        children: workflow
                            .edges
                            .iter()
                            .filter(|edge| edge.source == node.id)
                            .map(|edge| edge.target.clone())
                            .collect(),
                        is_disabled: node.is_disabled,
                    },
                )
            })
            .collect();

        let mut handle_children: HashMap<String, Vec<(String, Vec<String>)>> = HashMap::new();
        for edge in &workflow.edges {
            let Some(handle) = edge.source_handle.as_ref() else {
                continue;
            };
            let handles = handle_children.entry(edge.source.clone()).or_default();
            match handles.iter_mut().find(|(h, _)| h == handle) {
                Some((_, targets)) => targets.push(edge.target.clone()),
                None => handles.push((handle.clone(), vec![edge.target.clone()])),
            }
        }

        // TODO YJDoc2: check if we should make the error type as workflow error rather than reusing
        // the pipeline error
        let function_map = match workflow.register_functions().await {
            Ok(function_map) => function_map,
            Err(e) => {
                let pipeline_error = PipelineError {
                    pipeline_id: workflow.id.to_string(),
                    pipeline_name: workflow.name.to_string(),
                    error: Some(format!("Init error: failed to compile function: {e}")),
                    node_errors: HashMap::new(),
                };
                publish_error(ErrorData {
                    _timestamp: Utc::now().timestamp_micros(),
                    stream_params: Default::default(),
                    error_source: ErrorSource::Pipeline(pipeline_error),
                })
                .await;
                return Err(e);
            }
        };
        let sorted_nodes = match topological_sort(&node_map) {
            Ok(sorted) => sorted,
            Err(e) => {
                let pipeline_error = PipelineError {
                    pipeline_id: workflow.id.to_string(),
                    pipeline_name: workflow.name.to_string(),
                    error: Some(
                        "Init error: failed to sort pipeline nodes for execution".to_string(),
                    ),
                    node_errors: HashMap::new(),
                };
                publish_error(ErrorData {
                    _timestamp: Utc::now().timestamp_micros(),
                    stream_params: Default::default(),
                    error_source: ErrorSource::Pipeline(pipeline_error),
                })
                .await;
                return Err(e);
            }
        };
        let source_node_id = sorted_nodes
            .iter()
            .find(|id| {
                let node = node_map.get(*id).unwrap();
                matches!(node.node_data, NodeData::WorkflowTrigger)
            })
            .unwrap_or(&sorted_nodes[0])
            .to_owned();

        Ok(Self {
            id: workflow.id.to_string(),
            version: 0,
            name: workflow.name.to_string(),
            source_node_id,
            node_map,
            sorted_nodes,
            function_map,
            handle_children,
            is_realtime: false,
            kind: PipelineKind::User,
        })
    }

    pub async fn process_batch(
        &self,
        org_id: &str,
        records: Vec<Value>,
        stream_name: Option<String>,
    ) -> Result<HashMap<StreamParams, Vec<(usize, Value)>>> {
        let batch_size = records.len();
        let pipeline_name = self.name.clone();
        // Unique invocation ID to correlate logs across concurrent pipeline runs
        let inv_id = &format!("{:08x}", rand::random::<u32>());
        // Gated detailed timing logs (ZO_PRINT_KEY_EVENT). Per-batch / per-node only,
        // never per-record, to stay safe under high ingestion rate.
        let print_event = config::get_config().common.print_key_event;
        let batch_start = Instant::now();
        log::debug!(
            "[Pipeline] {pipeline_name} [inv={inv_id}]: process batch of size {batch_size}"
        );
        if batch_size == 0 {
            return Ok(HashMap::default());
        }

        // Source size of the batch (MB). Computed before records are consumed by the
        // pipeline. Usage is reported at the end with the real pipeline response time.
        let source_stream_params = self.get_source_stream_params();
        let source_size: f64 = records
            .iter()
            .map(|record| record.to_string().len() as f64)
            .sum::<f64>()
            / config::SIZE_IN_MB;

        if print_event {
            log::info!(
                "[Pipeline:Timing] [inv={inv_id}] start id={} name={} org={org_id} stream={:?} batch_size={batch_size} source_size_mb={source_size:.4} num_nodes={} num_funcs={}",
                self.id,
                pipeline_name,
                stream_name,
                self.sorted_nodes.len(),
                self.num_of_func(),
            );
        }

        // result_channel
        let (result_sender, mut result_receiver) =
            channel::<(usize, StreamParams, Value)>(batch_size);

        // error_channel
        let (error_sender, mut error_receiver) =
            channel::<(String, String, String, Option<String>, Option<Value>)>(batch_size);

        let mut node_senders = HashMap::new();
        let mut node_receivers = HashMap::new();

        for node_id in &self.sorted_nodes {
            let (sender, receiver) = channel::<PipelineItem>(batch_size);
            node_senders.insert(node_id.to_string(), sender);
            node_receivers.insert(node_id.to_string(), receiver);
        }

        // Spawn tasks for each node
        let mut node_tasks = Vec::with_capacity(self.sorted_nodes.len());
        for (idx, node_id) in self.sorted_nodes.iter().enumerate() {
            let pl_id_cp = self.id.to_string();
            let org_id_cp = org_id.to_string();
            let node = self.node_map.get(node_id).unwrap().clone();
            let node_receiver = node_receivers.remove(node_id).unwrap();
            let child_senders: Vec<_> = node
                .children
                .iter()
                .map(|child| node_senders.get(child).unwrap().clone())
                .collect();
            let result_sender_cp = node.children.is_empty().then_some(result_sender.clone());
            let error_sender_cp = error_sender.clone();
            let function_runtime: Option<CompiledFunctionRuntime> =
                self.function_map.get(node_id).cloned();
            let pipeline_name = pipeline_name.clone();
            let pipeline_kind = self.kind.clone();
            let stream_name = stream_name.clone();
            let inv_id_cp = inv_id.to_string();

            // WARN: Do not change. Processing node can only be done in a task, as the internals of
            // remote wal writer depends on the task id.
            let source_stream_name = source_stream_params.stream_name.to_string();
            let source_stream_type = source_stream_params.stream_type;
            // For LLM eval nodes, resolve the destination stream params from child leaf node
            // TODO: check if this is actually used, or no longer needed
            let _leaf_dest_stream = if matches!(&node.node_data, NodeData::LlmEvaluation(_)) {
                node.children.iter().find_map(|child_id| {
                    self.node_map.get(child_id).and_then(|child_node| {
                        if let NodeData::Stream(sp) = &child_node.node_data {
                            Some(sp.clone())
                        } else {
                            None
                        }
                    })
                })
            } else {
                None
            };
            let metadata = ProcessMetadata {
                pipeline_id: pl_id_cp,
                node_idx: idx,
                org_id: org_id_cp,
                pipeline_name,
                pipeline_kind,
                stream_name,
                source_stream_name,
                source_stream_type,
                inv_id: inv_id_cp,
                print_event,
                leaf_dest_stream: _leaf_dest_stream,
                return_value_for_error: false, // pipelines do not support this
                drop_on_abort: true,
                suppress_destinations: false, // pipelines have no destination nodes
                status_only_http_errors: false,
                cancel: None,
                flatten_records: true, // ingest depends on flattened records
                ingest_other_types: self.is_realtime,
            };
            let channels = ProcessChannels {
                receiver: node_receiver,
                child_senders,
                result_sender: result_sender_cp,
                error_sender: error_sender_cp,
                inputs_sender: None,  // not applicable for pipelines
                outputs_sender: None, // not applicable for pipelines
            };
            let task = tokio::spawn(process_node(
                metadata,
                node,
                function_runtime,
                channels,
                Vec::new(),
            ));
            node_tasks.push(task);
        }
        // Measure node task duration from when they were spawned (they start running
        // immediately), not from when we await them below.
        let node_tasks_start = Instant::now();

        // task to collect results
        let pl_name_for_results = pipeline_name.clone();
        let inv_id_for_results = inv_id.clone();
        let result_task = tokio::spawn(async move {
            log::debug!(
                "[Pipeline] {pl_name_for_results} [inv={inv_id_for_results}]: starts result collecting job"
            );
            let mut results = HashMap::new();
            while let Some((idx, stream_params, record)) = result_receiver.recv().await {
                if stream_params.stream_type != StreamType::Traces {
                    log::debug!("record: {:?}", record);
                    log::debug!(
                        "[Pipeline] {pl_name_for_results} [inv={inv_id_for_results}]: result collector got record for {}:{}",
                        stream_params.stream_type,
                        stream_params.stream_name,
                    );
                }

                results
                    .entry(stream_params)
                    .or_insert(Vec::new())
                    .push((idx, record));
            }
            results
        });

        // task to collect errors
        let mut pipeline_error = PipelineError::new(&self.id, &self.name);
        let inv_id_for_errors = inv_id.clone();
        let error_task = tokio::spawn(async move {
            log::debug!("[Pipeline] [inv={inv_id_for_errors}]: starts error collecting job");
            let mut count = 0;
            while let Some((node_id, node_type, error, fn_name, _)) = error_receiver.recv().await {
                // for pipelines, we do not store the values
                pipeline_error.add_node_error(node_id, node_type, error, fn_name, None);
                count += 1;
            }
            log::debug!("[Pipeline] [inv={inv_id_for_errors}]: collected {count} errors");
            if count > 0 {
                Some(pipeline_error)
            } else {
                None
            }
        });

        // Send records to the source node to begin processing
        let flattened = {
            let source_node = self.node_map.get(&self.source_node_id).unwrap();
            matches!(&source_node.node_data, NodeData::Stream(stream_params) if stream_params.stream_type == StreamType::Metrics)
        };
        let source_sender = node_senders.remove(&self.source_node_id).unwrap();
        for (idx, record) in records.into_iter().enumerate() {
            let pipeline_item = PipelineItem {
                idx,
                record,
                flattened,
            };
            if let Err(send_err) = source_sender.send(pipeline_item).await {
                log::error!(
                    "[Pipeline] {pipeline_name} [inv={inv_id}]: Error sending original records into source Node for {send_err}"
                );
                break;
            }
        }
        drop(source_sender);
        drop(result_sender);
        drop(error_sender);
        drop(node_senders);
        log::debug!(
            "[Pipeline] {pipeline_name} [inv={inv_id}]: All records send into pipeline for processing"
        );

        // Wait for all node tasks to complete
        if let Err(e) = try_join_all(node_tasks).await {
            log::error!(
                "[Pipeline] {pipeline_name} [inv={inv_id}]: node processing jobs failed: {e}"
            );
        }
        let node_tasks_ms = node_tasks_start.elapsed().as_millis();

        // Publish errors if received any
        let error_task_start = Instant::now();
        if let Some(pipeline_errors) = error_task.await.map_err(|e| {
            log::error!(
                "[Pipeline] {pipeline_name} [inv={inv_id}]: error collecting job failed: {e}"
            );
            anyhow!("[Pipeline] error collecting job failed: {}", e)
        })? {
            let stream_params = self.get_source_stream_params();
            log::error!(
                "[Pipeline] [inv={inv_id}] id: {}, name: {}, node_errors: {:?}",
                pipeline_errors.pipeline_id,
                pipeline_errors.pipeline_name,
                pipeline_errors.node_errors
            );
            let error_data = ErrorData {
                _timestamp: Utc::now().timestamp_micros(),
                stream_params,
                error_source: ErrorSource::Pipeline(pipeline_errors),
            };
            log::debug!(
                "[Pipeline] {pipeline_name} [inv={inv_id}]: execution errors occurred and published"
            );
            publish_error(error_data).await;
        }
        let error_collect_ms = error_task_start.elapsed().as_millis();

        let result_task_start = Instant::now();
        let results = result_task.await.map_err(|e| {
            log::error!(
                "[Pipeline] {pipeline_name} [inv={inv_id}]: result collecting job failed: {e}"
            );
            anyhow!("[Pipeline] result collecting job failed: {}", e)
        })?;
        let result_collect_ms = result_task_start.elapsed().as_millis();

        // Histogram metrics (always on): realtime pipeline batch execution time (ms)
        // and batch size, labeled by pipeline so latency can be attributed per pipeline.
        let elapsed_secs = batch_start.elapsed().as_secs_f64();
        if self.is_realtime {
            metrics::PIPELINE_EXEC_TIME_MS
                .with_label_values(&[org_id, &self.id])
                .observe(elapsed_secs * 1000.0);
            metrics::PIPELINE_EXEC_BATCH_SIZE
                .with_label_values(&[org_id, &self.id])
                .observe(batch_size as f64);
        }

        if print_event {
            let total_ms = batch_start.elapsed().as_millis();
            let out_records: usize = results.values().map(|v| v.len()).sum();
            let secs = batch_start.elapsed().as_secs_f64();
            let (records_per_sec, mb_per_sec) = if secs > 0.0 {
                (batch_size as f64 / secs, source_size / secs)
            } else {
                (0.0, 0.0)
            };
            log::info!(
                "[Pipeline:Timing] [inv={inv_id}] done id={} name={} stream_groups={} batch_size={batch_size} source_size_mb={source_size:.4} out_records={out_records} total_ms={total_ms} node_tasks_ms={node_tasks_ms} result_collect_ms={result_collect_ms} error_collect_ms={error_collect_ms} records_per_sec={records_per_sec:.1} mb_per_sec={mb_per_sec:.4}",
                self.id,
                pipeline_name,
                results.len()
            );
        }

        // Report pipeline ingestion usage LAST, with response_time set to the time
        // spent by the pipeline processing this batch (milliseconds, f64).
        if source_size > 0.0 {
            let req_stats = config::meta::self_reporting::usage::RequestStats {
                size: source_size,
                records: batch_size as i64,
                response_time: elapsed_secs * 1000.0,
                ..config::meta::self_reporting::usage::RequestStats::default()
            };

            usage_reporting::report_request_usage_stats(
                req_stats,
                org_id,
                &self.id,
                source_stream_params.stream_type,
                config::meta::self_reporting::usage::UsageType::Pipeline,
                0, // No functions for source stream ingestion
                chrono::Utc::now().timestamp_micros(),
            )
            .await;
        }

        // A realtime run's leaf of another stream type ingests its rows inside process_node.
        Ok(results)
    }

    pub async fn process_workflow(
        &self,
        org_id: &str,
        records: Vec<Value>,
        from_node: Option<String>,
        options: WorkflowRunOptions,
    ) -> Result<WorkflowResult> {
        let batch_size = records.len();
        let pipeline_name = self.name.clone();
        // Unique invocation ID to correlate logs across concurrent pipeline runs
        let inv_id = &format!("{:08x}", rand::random::<u32>());
        let batch_start = Instant::now();
        if batch_size == 0 {
            return Ok(Default::default());
        }

        // Source size of the batch (MB). Computed before records are consumed by the
        // pipeline. Usage is reported at the end with the real pipeline response time.
        let source_size: f64 = records
            .iter()
            .map(|record| record.to_string().len() as f64)
            .sum::<f64>()
            / config::SIZE_IN_MB;

        // result_channel
        let (result_sender, mut result_receiver) =
            channel::<(usize, StreamParams, Value)>(batch_size);

        // error_channel
        let (error_sender, mut error_receiver) =
            channel::<(String, String, String, Option<String>, Option<Value>)>(batch_size);

        // inputs_channel
        let (inputs_sender, mut inputs_receiver) = channel::<(String, Value)>(batch_size);
        let (outputs_sender, mut outputs_receiver) = channel::<(String, Value)>(batch_size);

        let mut node_senders = HashMap::new();
        let mut node_receivers = HashMap::new();

        for node_id in &self.sorted_nodes {
            let (sender, receiver) = channel::<PipelineItem>(batch_size);
            node_senders.insert(node_id.to_string(), sender);
            node_receivers.insert(node_id.to_string(), receiver);
        }

        // Spawn tasks for each node
        let mut tasks = tokio::task::JoinSet::new();
        for (idx, node_id) in self.sorted_nodes.iter().enumerate() {
            let pl_id_cp = self.id.to_string();
            let org_id_cp = org_id.to_string();
            let node = self.node_map.get(node_id).unwrap().clone();
            let node_receiver = node_receivers.remove(node_id).unwrap();
            let child_senders: Vec<_> = node
                .children
                .iter()
                .map(|child| node_senders.get(child).unwrap().clone())
                .collect();
            let result_sender_cp = node.children.is_empty().then_some(result_sender.clone());
            let error_sender_cp = error_sender.clone();
            let inputs_sender_cp = inputs_sender.clone();
            let outputs_sender_cp = outputs_sender.clone();
            let function_runtime: Option<CompiledFunctionRuntime> =
                self.function_map.get(node_id).cloned();
            let pipeline_name = pipeline_name.clone();
            let inv_id_cp = inv_id.to_string();

            // For LLM eval nodes, resolve the destination stream params from child leaf node
            // TODO: check if this is actually used, or no longer needed
            let _leaf_dest_stream = if matches!(&node.node_data, NodeData::LlmEvaluation(_)) {
                node.children.iter().find_map(|child_id| {
                    self.node_map.get(child_id).and_then(|child_node| {
                        if let NodeData::Stream(sp) = &child_node.node_data {
                            Some(sp.clone())
                        } else {
                            None
                        }
                    })
                })
            } else {
                None
            };
            let metadata = ProcessMetadata {
                pipeline_id: pl_id_cp,
                node_idx: idx,
                org_id: org_id_cp,
                pipeline_name,
                pipeline_kind: PipelineKind::User,
                stream_name: None,
                source_stream_type: StreamType::Logs,
                inv_id: inv_id_cp,
                print_event: false, // do not print events for workflows
                leaf_dest_stream: _leaf_dest_stream,
                return_value_for_error: true,
                drop_on_abort: false,
                suppress_destinations: options.suppress_destinations,
                status_only_http_errors: options.status_only_http_errors,
                cancel: options.cancel.clone(),
                flatten_records: false,
                source_stream_name: "system_workflow_trigger".to_string(),
                ingest_other_types: true,
            };
            let channels = ProcessChannels {
                receiver: node_receiver,
                child_senders,
                result_sender: result_sender_cp,
                error_sender: error_sender_cp,
                inputs_sender: Some(inputs_sender_cp),
                outputs_sender: Some(outputs_sender_cp),
            };
            let handle_routes = self
                .handle_children
                .get(node_id)
                .map(|handles| {
                    handles
                        .iter()
                        .map(|(handle, targets)| {
                            let senders = targets
                                .iter()
                                .filter_map(|target| node_senders.get(target).cloned())
                                .collect();
                            (handle.clone(), senders)
                        })
                        .collect()
                })
                .unwrap_or_default();
            tasks.spawn(async move {
                NodeTaskOutput::Node(
                    process_node(metadata, node, function_runtime, channels, handle_routes).await,
                )
            });
        }

        // task to collect results
        let pl_name_for_results = pipeline_name.clone();
        let inv_id_for_results = inv_id.clone();
        tasks.spawn(async move {
            log::debug!(
                "[Workflow] {pl_name_for_results} [inv={inv_id_for_results}]: starts result collecting job"
            );
            let mut results = HashMap::new();
            while let Some((idx, stream_params, record)) = result_receiver.recv().await {
                log::debug!(
                    "[Workflow] {pl_name_for_results} [inv={inv_id_for_results}]: result collector got record for {}:{}",
                    stream_params.stream_type,
                    stream_params.stream_name,
                );

                results
                    .entry(stream_params)
                    .or_insert(Vec::new())
                    .push((idx, record));
            }
            NodeTaskOutput::Results(results)
        });

        // task to collect errors
        let mut pipeline_error = PipelineError::new(&self.id, &self.name);
        let inv_id_for_errors = inv_id.clone();
        tasks.spawn(async move {
            log::debug!("[Workflow] [inv={inv_id_for_errors}]: starts error collecting job");
            let mut count = 0;
            while let Some((node_id, node_type, error, fn_name, val)) = error_receiver.recv().await
            {
                pipeline_error.add_node_error(node_id, node_type, error, fn_name, val);
                count += 1;
            }
            log::debug!("[Workflow] [inv={inv_id_for_errors}]: collected {count} errors");
            NodeTaskOutput::Errors((count > 0).then_some(pipeline_error))
        });

        tasks.spawn(async move {
            let mut input_map = HashMap::new();
            while let Some((node_id, val)) = inputs_receiver.recv().await {
                input_map.entry(node_id).or_insert(vec![]).push(val);
            }
            NodeTaskOutput::Inputs(input_map)
        });

        tasks.spawn(async move {
            let mut outputs_map = HashMap::new();
            while let Some((node_id, val)) = outputs_receiver.recv().await {
                outputs_map.entry(node_id).or_insert(vec![]).push(val);
            }
            NodeTaskOutput::Outputs(outputs_map)
        });

        // Send records to the source node to begin processing
        let flattened = {
            let source_node = self.node_map.get(&self.source_node_id).unwrap();
            matches!(&source_node.node_data, NodeData::Stream(stream_params) if stream_params.stream_type == StreamType::Metrics)
        };
        let source_sender = match from_node {
            Some(v) => {
                let Some(node) = node_senders.remove(&v) else {
                    return Err(anyhow::anyhow!("node with id {v} not fond in workflow"));
                };
                node
            }
            None => node_senders.remove(&self.source_node_id).unwrap(),
        };
        for (idx, record) in records.into_iter().enumerate() {
            let pipeline_item = PipelineItem {
                idx,
                record,
                flattened,
            };
            if let Err(send_err) = source_sender.send(pipeline_item).await {
                log::error!(
                    "[Workflow] {pipeline_name} [inv={inv_id}]: Error sending original records into source Node for {send_err}"
                );
                break;
            }
        }
        drop(source_sender);
        drop(result_sender);
        drop(error_sender);
        drop(node_senders);
        drop(inputs_sender);
        drop(outputs_sender);
        log::debug!(
            "[Workflow] {pipeline_name} [inv={inv_id}]: All records send into pipeline for processing"
        );

        // Wait for all node tasks to complete
        log::debug!(
            "[Workflow] {pipeline_name} [inv={inv_id}]: waiting for all node tasks to complete"
        );
        let task_outputs = join_node_tasks(tasks, options.cancel.as_ref())
            .await
            .inspect_err(|_| {
                log::info!(
                    "[Workflow] {pipeline_name} [inv={inv_id}]: run cancelled after every task drained"
                );
            })?;
        log::debug!("[Workflow] {pipeline_name} [inv={inv_id}]: all node tasks completed");

        let (mut results, mut errors, mut inputs, mut outputs) = (None, None, None, None);
        for output in task_outputs {
            match output {
                NodeTaskOutput::Node(Err(e)) => {
                    log::debug!("[Workflow] {pipeline_name} [inv={inv_id}]: node returned {e}");
                }
                NodeTaskOutput::Node(Ok(())) => {}
                NodeTaskOutput::Results(v) => results = Some(v),
                NodeTaskOutput::Errors(v) => errors = Some(v),
                NodeTaskOutput::Inputs(v) => inputs = Some(v),
                NodeTaskOutput::Outputs(v) => outputs = Some(v),
            }
        }

        let errors = errors.ok_or_else(|| anyhow!("[Workflow] error collecting job failed"))?;
        let inputs = inputs.ok_or_else(|| anyhow!("[Workflow] input collecting job failed"))?;
        let outputs = outputs.ok_or_else(|| anyhow!("[Workflow] output collecting job failed"))?;

        let node_errors = errors
            .as_ref()
            .map(|v| v.node_errors.clone())
            .unwrap_or_default();

        if let Some(pipeline_errors) = errors {
            // TODO YJDOc2: maybe change error type?
            log::error!(
                "[Workflow] [inv={inv_id}] id: {}, name: {}, {:?}, total {} nodes errored while executing",
                pipeline_errors.pipeline_id,
                pipeline_errors.pipeline_name,
                pipeline_errors.error,
                pipeline_errors.node_errors.len()
            );
            let error_data = ErrorData {
                _timestamp: Utc::now().timestamp_micros(),
                stream_params: Default::default(),
                error_source: ErrorSource::Pipeline(pipeline_errors),
            };
            log::debug!(
                "[Workflow] {pipeline_name} [inv={inv_id}]: execution errors occurred and published"
            );
            publish_error(error_data).await;
        }

        let results = results.ok_or_else(|| anyhow!("[Workflow] result collecting job failed"))?;
        log::debug!(
            "[Workflow] {pipeline_name} [inv={inv_id}]: result collector returned {} stream groups",
            results.len()
        );

        // Report pipeline ingestion usage LAST, with response_time set to the time
        // spent by the pipeline processing this batch (milliseconds, f64).
        let elapsed_secs = batch_start.elapsed().as_secs_f64();
        if source_size > 0.0 {
            let req_stats = config::meta::self_reporting::usage::RequestStats {
                size: source_size,
                records: batch_size as i64,
                response_time: elapsed_secs * 1000.0,
                ..config::meta::self_reporting::usage::RequestStats::default()
            };

            // TODO YJDoc2: change usage type?
            usage_reporting::report_request_usage_stats(
                req_stats,
                org_id,
                &self.id,
                StreamType::Logs,
                config::meta::self_reporting::usage::UsageType::Pipeline,
                0, // No functions for source stream ingestion
                chrono::Utc::now().timestamp_micros(),
            )
            .await;
        }

        // Cross-type leaf nodes ingest directly via ingestion_service inside process_node,
        // so results here only contain same-type records for the caller to handle.
        Ok(WorkflowResult {
            stream_details: results,
            errors: node_errors,
            inputs,
            outputs,
        })
    }

    pub fn get_all_destination_streams(&self) -> Vec<StreamParams> {
        self.node_map
            .values()
            .filter_map(|exec_node| {
                if exec_node.children.is_empty() {
                    if let NodeData::Stream(stream_params) = &exec_node.node_data {
                        (!stream_params.stream_name.contains("{")).then(|| stream_params.clone())
                    } else {
                        None
                    }
                } else {
                    None
                }
            })
            .collect()
    }

    pub fn num_of_func(&self) -> usize {
        self.node_map
            .values()
            .filter(|exec_node| matches!(exec_node.node_data, NodeData::Function(_)))
            .count()
    }

    pub fn function_names(&self) -> impl Iterator<Item = &str> {
        self.node_map
            .values()
            .filter_map(|exec_node| match &exec_node.node_data {
                NodeData::Function(func_params) => Some(func_params.name.as_str()),
                _ => None,
            })
    }

    pub fn get_pipeline_id(&self) -> &str {
        &self.id
    }

    pub fn get_pipeline_name(&self) -> &str {
        &self.name
    }

    fn get_source_stream_params(&self) -> StreamParams {
        // source_node_id must exist in node_map
        match &self.node_map.get(&self.source_node_id).unwrap().node_data {
            NodeData::Stream(stream_params) => stream_params.clone(),
            NodeData::Query(derived_stream) => StreamParams::new(
                &derived_stream.org_id,
                "DerivedStream",
                derived_stream.stream_type,
            ),
            _ => unreachable!(), // compile admits only a Stream or Query source node
        }
    }
}

impl ExecutableNode {
    pub fn node_type(&self) -> String {
        self.to_string()
    }

    /// Human-readable label for timing logs, e.g. "function:my_vrl_fn" or
    /// "stream:logs:default", so node latencies can be told apart in pipelines
    /// with many nodes.
    fn timing_label(&self) -> String {
        match &self.node_data {
            NodeData::Function(p) => format!("function:{}", p.name),
            NodeData::Stream(p) => format!("stream:{}:{}", p.stream_type, p.stream_name),
            NodeData::RemoteStream(p) => format!("remote_stream:{}", p.destination_name),
            NodeData::Condition(_) => "condition".to_string(),
            NodeData::Query(_) => "query".to_string(),
            NodeData::LlmEvaluation(p) => format!("llm_evaluation:{}", p.name),
            NodeData::WorkflowTrigger => "workflow_trigger".to_string(),
            NodeData::Destination(d) => format!("destination:{}", d.destination_id),
            NodeData::Branch(p) => format!("branch:{}", p.cases.len()),
            NodeData::Unsupported => "unsupported".to_string(),
        }
    }
}

impl std::fmt::Display for ExecutableNode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match &self.node_data {
            NodeData::Stream(_) => write!(f, "stream"),
            NodeData::Query(_) => write!(f, "query"),
            NodeData::Function(_) => write!(f, "function"),
            NodeData::Condition(_) => write!(f, "condition"),
            NodeData::RemoteStream(_) => write!(f, "remote_stream"),
            NodeData::LlmEvaluation(_) => write!(f, "llm_evaluation"),
            NodeData::WorkflowTrigger => write!(f, "workflow_trigger"),
            NodeData::Destination(_) => write!(f, "destination"),
            NodeData::Branch(_) => write!(f, "branch"),
            NodeData::Unsupported => write!(f, "unsupported"),
        }
    }
}

#[derive(Debug, Clone)]
struct PipelineItem {
    idx: usize,
    record: Value,
    flattened: bool,
}

#[derive(Clone)]
#[allow(unused)]
struct ProcessMetadata {
    pipeline_id: String,
    node_idx: usize,
    org_id: String,
    pipeline_name: String,
    pipeline_kind: PipelineKind,
    stream_name: Option<String>,
    source_stream_name: String,
    source_stream_type: StreamType,
    inv_id: String,
    print_event: bool,
    leaf_dest_stream: Option<StreamParams>,
    return_value_for_error: bool,
    // workflows forward an aborted row and report it, as before; only pipelines drop it
    drop_on_abort: bool,
    suppress_destinations: bool,
    status_only_http_errors: bool,
    cancel: Option<CancellationToken>,
    /// Ingest flattens so conditions can index a flat row; a workflow's event shape is a
    /// user-facing contract, so it is preserved and columns are resolved against it.
    flatten_records: bool,
    /// A realtime caller writes only its own stream type; a scheduled caller writes every
    /// destination with the node's meta (enrichment `append_data`), so it gets all rows back.
    ingest_other_types: bool,
}

#[allow(clippy::type_complexity)]
struct ProcessChannels {
    receiver: Receiver<PipelineItem>,
    child_senders: Vec<Sender<PipelineItem>>,
    result_sender: Option<Sender<(usize, StreamParams, Value)>>,
    error_sender: Sender<(String, String, String, Option<String>, Option<Value>)>,
    inputs_sender: Option<Sender<(String, Value)>>,
    outputs_sender: Option<Sender<(String, Value)>>,
}

impl ProcessChannels {
    // TODO YJDoc2: eventually implement these fns for other channels as well, so we have
    // a common place for error logging and handling, instead of repeating the same code
    // in each of the node processing fns
    async fn send_input(&mut self, metadata: &ProcessMetadata, id: &str, value: &Value) {
        if let Some(ref mut channel) = self.inputs_sender
            && let Err(e) = channel.send((id.to_string(), value.clone())).await
        {
            log::error!(
                "[Pipeline] {} [inv={}] error sending input via input channel for node {id} : {e}",
                metadata.pipeline_name,
                metadata.inv_id
            );
        }
    }
    async fn send_output(&mut self, metadata: &ProcessMetadata, id: &str, value: &Value) {
        if let Some(ref mut channel) = self.outputs_sender
            && let Err(e) = channel.send((id.to_string(), value.clone())).await
        {
            log::error!(
                "[Pipeline] {} [inv={}] error sending output via output channel for node {id} : {e}",
                metadata.pipeline_name,
                metadata.inv_id
            );
        }
    }
}

/// What one pipeline destination batch came back with; both texts are safe to show.
#[cfg(any(feature = "enterprise", test))]
enum BatchSent {
    /// The receiver's body, capped.
    Delivered(String),
    /// Why the batch was not delivered.
    Failed(String),
}

async fn join_node_tasks(
    mut tasks: tokio::task::JoinSet<NodeTaskOutput>,
    cancel: Option<&CancellationToken>,
) -> Result<Vec<NodeTaskOutput>, RunCancelled> {
    let mut outputs = Vec::with_capacity(tasks.len());
    loop {
        let next = match cancel {
            Some(cancel) => tokio::select! {
                biased;
                _ = cancel.cancelled() => None,
                next = tasks.join_next() => Some(next),
            },
            None => Some(tasks.join_next().await),
        };
        match next {
            None => {
                tasks.abort_all();
                while tasks.join_next().await.is_some() {}
                return Err(RunCancelled);
            }
            Some(None) => return Ok(outputs),
            Some(Some(Ok(output))) => outputs.push(output),
            Some(Some(Err(e))) => log::error!("[Workflow] node processing job failed: {e}"),
        }
    }
}

async fn process_node(
    metadata: ProcessMetadata,
    node: ExecutableNode,
    function_runtime: Option<CompiledFunctionRuntime>,
    mut channels: ProcessChannels,
    handle_routes: Vec<(String, Vec<Sender<PipelineItem>>)>,
) -> Result<()> {
    let pl_name = metadata.pipeline_name.clone();
    let node_idx = metadata.node_idx;
    let inv_id = metadata.inv_id.clone();
    let print_event = metadata.print_event;

    // Per-node timing (gated by ZO_PRINT_KEY_EVENT). Aggregated per batch, never
    // per-record. `node_label` distinguishes nodes (e.g. the VRL fn name) so node
    // latencies can be told apart in pipelines with many nodes.
    let node_label = node.timing_label();
    let node_type = node.node_type();
    let node_start = Instant::now();
    // wall time spent doing CPU work inside this node's loop (flatten + fn/eval),
    // excluding time blocked on `recv().await` from upstream.
    let mut busy = Duration::ZERO;

    // let the workflow trigger node always fired even if disabled, as it is the first node and must
    // run
    if node.is_disabled && !matches!(node.node_data, NodeData::WorkflowTrigger) {
        let mut count: usize = 0;
        while let Some(item) = channels.receiver.recv().await {
            channels
                .send_output(&metadata, &node.id, &item.record)
                .await;
            send_to_children(&mut channels.child_senders, item, &node.to_string()).await;
            count += 1;
        }
        log::info!(
            "[Pipeline] {pl_name} [inv={inv_id}]: node {node_idx} disabled passed {count} records to children, ({:?}) task returning",
            node.node_data
        );
        return Ok(());
    }

    let count = match &node.node_data {
        NodeData::WorkflowTrigger => {
            let mut count: usize = 0;
            while let Some(item) = channels.receiver.recv().await {
                channels.send_input(&metadata, &node.id, &item.record).await;
                channels
                    .send_output(&metadata, &node.id, &item.record)
                    .await;
                send_to_children(&mut channels.child_senders, item, "WorkflowTrigger").await;
                count += 1;
            }
            count
        }
        NodeData::Stream(stream_params) => {
            process_stream_node(stream_params, metadata, &node, channels, &mut busy).await
        }
        NodeData::Condition(condition_params) => {
            process_condition_node(condition_params, metadata, &node, channels, &mut busy).await
        }
        NodeData::Function(func_params) => {
            process_function_node(
                func_params,
                metadata,
                &node,
                function_runtime,
                channels,
                &mut busy,
            )
            .await
        }
        NodeData::Query(_) => {
            // source node for Scheduled pipeline. Directly send to children nodes
            log::debug!(
                "[Pipeline] {} [inv={inv_id}]: query node {} starts processing",
                metadata.pipeline_name,
                metadata.node_idx
            );
            let mut count: usize = 0;
            while let Some(item) = channels.receiver.recv().await {
                send_to_children(&mut channels.child_senders, item, "QueryNode").await;
                count += 1;
            }
            log::debug!(
                "[Pipeline] {} [inv={inv_id}]: query node {} done processing {count} records",
                metadata.pipeline_name,
                metadata.node_idx
            );
            count
        }
        #[cfg(feature = "enterprise")]
        NodeData::RemoteStream(remote_stream) => {
            process_remote_stream_node(remote_stream, metadata, &node, channels).await?
        }
        #[cfg(not(feature = "enterprise"))]
        NodeData::RemoteStream(_) => {
            let err_msg = "[Pipeline]: remote destination is not supported in open source version. Records dropped".to_string();
            log::error!(
                "[Pipeline] {} [inv={inv_id}]: {err_msg}",
                metadata.pipeline_name
            );
            if let Err(send_err) = channels
                .error_sender
                .send((node.id.to_string(), node.node_type(), err_msg, None, None))
                .await
            {
                log::error!(
                    "[Pipeline({})] {} [inv={inv_id}]: DestinationNode failed sending errors for collection caused by: {send_err}",
                    metadata.pipeline_id,
                    metadata.pipeline_name,
                );
            }
            0
        }
        #[cfg(feature = "enterprise")]
        NodeData::LlmEvaluation(params) => {
            process_llm_evaluation_node(params, metadata, channels).await
        }
        #[cfg(not(feature = "enterprise"))]
        NodeData::LlmEvaluation(_) => {
            log::warn!(
                "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {node_idx} skipped because online evals are enterprise-only",
                metadata.pipeline_name
            );
            let mut skipped_count = 0usize;
            while channels.receiver.recv().await.is_some() {
                skipped_count += 1;
            }
            log::info!(
                "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {node_idx} skipped {skipped_count} records",
                metadata.pipeline_name
            );
            0
        }

        #[cfg(feature = "enterprise")]
        NodeData::Destination(dest) => {
            process_destination_node(metadata, channels, &node, dest).await?
        }
        #[cfg(not(feature = "enterprise"))]
        NodeData::Destination(_) => {
            log::warn!(
                "[Workflow] {} [inv={inv_id}]: Destination node {node_idx} skipped because workflows are enterprise-only",
                metadata.pipeline_name
            );
            let mut skipped_count = 0usize;
            while channels.receiver.recv().await.is_some() {
                skipped_count += 1;
            }
            log::info!(
                "[Pipeline] {} [inv={inv_id}]: destination {node_idx} skipped {skipped_count} records",
                metadata.pipeline_name
            );
            0
        }

        NodeData::Branch(branch_params) => {
            process_branch_node(
                branch_params,
                metadata,
                &node,
                channels,
                handle_routes,
                &mut busy,
            )
            .await
            .routed
        }

        // a newer node type this build cannot run: one counted error so the run surfaces as errored
        NodeData::Unsupported => {
            log::warn!(
                "[Pipeline] {} [inv={inv_id}]: node {node_idx} has a node type this version does not support",
                metadata.pipeline_name
            );
            let mut errored_count = 0usize;
            while let Some(item) = channels.receiver.recv().await {
                channels.send_input(&metadata, &node.id, &item.record).await;
                errored_count += 1;
            }
            if let Err(send_err) = channels
                .error_sender
                .send((
                    node.id.to_string(),
                    node.node_type(),
                    format!(
                        "node type not supported by this version, {errored_count} records not processed"
                    ),
                    None,
                    None,
                ))
                .await
            {
                log::error!(
                    "[Pipeline] {} [inv={inv_id}]: UnsupportedNode failed sending errors for collection caused by: {send_err}",
                    metadata.pipeline_name
                );
            }
            log::info!(
                "[Pipeline] {} [inv={inv_id}]: unsupported node {node_idx} errored {errored_count} records",
                metadata.pipeline_name
            );
            0
        }
    };

    // all cloned senders dropped when function goes out of scope -> close the channel
    log::info!(
        "[Pipeline] {pl_name} [inv={inv_id}]: node {node_idx} ({:?}) task returning",
        node.node_data
    );

    if print_event {
        let node_ms = node_start.elapsed().as_millis();
        let busy_ms = busy.as_millis();
        // wait_ms ~= time blocked on upstream (channel recv). High wait_ms with low
        // busy_ms under low CPU points at upstream/downstream stalls, not this node.
        let wait_ms = node_ms.saturating_sub(busy_ms);
        log::info!(
            "[Pipeline:Timing] [inv={inv_id}] name={pl_name} node idx={node_idx} type={node_type} label={node_label} records={count} node_ms={node_ms} busy_ms={busy_ms} wait_ms={wait_ms}"
        );
    }

    Ok(())
}

#[cfg(feature = "enterprise")]
fn is_allowed_eval_source(
    pipeline_kind: &PipelineKind,
    stream_name: &str,
    stream_type: StreamType,
) -> bool {
    matches!(pipeline_kind, PipelineKind::Evaluation)
        && stream_type == StreamType::Traces
        && !infra::table::online_eval_jobs::is_reserved_eval_source_stream(stream_name)
}

#[cfg(feature = "enterprise")]
async fn process_llm_evaluation_node(
    params: &config::meta::pipeline::components::LlmEvaluationParams,
    metadata: ProcessMetadata,
    mut channels: ProcessChannels,
) -> usize {
    let mut count: usize = 0;
    let inv_id = metadata.inv_id;
    if !is_allowed_eval_source(
        &metadata.pipeline_kind,
        &metadata.source_stream_name,
        metadata.source_stream_type,
    ) {
        log::error!(
            "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {} blocked source {}:{}",
            metadata.pipeline_name,
            metadata.node_idx,
            metadata.source_stream_type,
            metadata.source_stream_name
        );
        while channels.receiver.recv().await.is_some() {
            count += 1;
        }
        return count;
    }
    if !o2_enterprise::enterprise::common::config::get_config()
        .llm_eval_config
        .enabled
    {
        log::warn!(
            "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {} skipped because online evals are disabled",
            metadata.pipeline_name,
            metadata.node_idx
        );
        while channels.receiver.recv().await.is_some() {
            count += 1;
        }
        log::info!(
            "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {} skipped {count} records",
            metadata.pipeline_name,
            metadata.node_idx
        );
        return count;
    }

    log::info!(
        "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {} starts processing",
        metadata.pipeline_name,
        metadata.node_idx
    );

    let scorer_refs = params.scorers.clone();

    let job_id = params.job_id.as_deref();
    while let Some(item) = channels.receiver.recv().await {
        if let Some(mut ctx) =
            crate::llm_evaluations::eval_jobs::executor_runtime::extract_context_from_span(
                &metadata.org_id,
                job_id,
                &item.record,
                &metadata.source_stream_name,
                &metadata.source_stream_type.to_string(),
            )
        {
            let eval_run_id = config::ider::generate();
            ctx.eval_run_id = Some(eval_run_id.clone());
            ctx.job_version = params.job_version;
            ctx.sampling_rate = Some(params.sampling_rate);
            let sampled = should_sample_eval_record(&item.record, item.idx, params.sampling_rate);
            ctx.sampled = Some(sampled);

            if !sampled {
                let skipped_trace = crate::llm_evaluations::evaluator_trace::create_evaluator_trace(
                    crate::llm_evaluations::evaluator_trace::EvaluatorTraceInput {
                        org_id: ctx.org_id.clone(),
                        evaluator_trace_id: ctx.evaluator_trace_id.clone(),
                        evaluator_span_id: None,
                        parent_span_id: None,
                        is_root: false,
                        target_scope: ctx.target_scope,
                        target_id: ctx.target_id.clone(),
                        target_span_id: ctx.span_id.clone(),
                        target_trace_id: ctx.trace_id.clone(),
                        target_session_id: ctx.session_id.clone(),
                        target_stream: ctx.source_stream.clone(),
                        target_stream_type: ctx.source_stream_type.clone(),
                        target_agent_name: ctx.agent_name.clone(),
                        target_agent_id: ctx.agent_id.clone(),
                        target_agent_env: ctx.agent_env.clone(),
                        target_agent_version: ctx.agent_version.clone(),
                        scorer_id: None,
                        scorer_version: None,
                        scorer_type: None,
                        job_id: ctx.job_id.clone(),
                        job_version: ctx.job_version.map(|version| version.to_string()),
                        score_config_id: None,
                        score_config_version: None,
                        eval_run_id: Some(eval_run_id),
                        task_id: None,
                        score_id: None,
                        evaluation_key: None,
                        provider_id: None,
                        provider_name: None,
                        provider_type: None,
                        model: None,
                        latency_ms: 0,
                        prompt_tokens: None,
                        completion_tokens: None,
                        total_tokens: None,
                        sampling_rate: Some(params.sampling_rate),
                        sampled: Some(false),
                        status: config::meta::self_reporting::evaluator::status::SKIPPED
                            .to_string(),
                        error_kind: None,
                        error_message: None,
                        skip_reason: Some("sampling".to_string()),
                        prompt_attribution: None,
                        prompt: None,
                        response: None,
                    },
                );
                let observation = o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::UnsampledObservation {
                    org_id: metadata.org_id.clone(),
                    evaluator_traces: vec![skipped_trace],
                    node_idx: metadata.node_idx,
                };
                if let Err(e) = o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::enqueue_unsampled_observation(observation) {
                    o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::log_enqueue_error(
                        &metadata.pipeline_name,
                        metadata.node_idx,
                        e,
                    );
                }
                count += 1;
                continue;
            }

            let observation = o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::SpanObservation {
                pipeline_name: metadata.pipeline_name.clone(),
                node_idx: metadata.node_idx,
                ctx,
                job_version: params.job_version,
                input_mapping: params.input_mapping.clone(),
                scorer_refs: scorer_refs.clone(),
            };
            if let Err(e) = o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::enqueue_span_observation(observation).await {
                o2_enterprise::enterprise::llm_evaluations::eval_jobs::async_executor::log_enqueue_error(
                    &metadata.pipeline_name,
                    metadata.node_idx,
                    e,
                );
            }
        }
        count += 1;
    }

    log::info!(
        "[Pipeline] {} [inv={inv_id}]: LLM evaluation node {} done processing {count} records",
        metadata.pipeline_name,
        metadata.node_idx
    );
    count
}

#[cfg(feature = "enterprise")]
async fn process_remote_stream_node(
    remote_stream: &config::meta::stream::RemoteStreamParams,
    metadata: ProcessMetadata,
    node: &ExecutableNode,
    mut channels: ProcessChannels,
) -> Result<usize, anyhow::Error> {
    let mut count: usize = 0;
    let cfg = config::get_config();
    let mut records = vec![];
    let inv_id = metadata.inv_id;
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: Destination node {} starts processing, remote_stream : {remote_stream:?}",
        metadata.pipeline_name,
        metadata.node_idx
    );
    let now = config::utils::time::now_micros();
    let min_ts = now - cfg.limit.ingest_allowed_upto_micro;
    let max_ts = now + cfg.limit.ingest_allowed_in_future_micro;
    while let Some(pipeline_item) = channels.receiver.recv().await {
        let PipelineItem {
            mut record,
            flattened,
            ..
        } = pipeline_item;

        let value_copy = if metadata.return_value_for_error {
            Some(record.clone())
        } else {
            None
        };

        // pipeline-only node: never gated on flatten_records, ingest always flattens
        if !flattened && !record.is_null() && record.is_object() {
            record = match flatten::flatten_with_level(record, cfg.limit.ingest_flatten_level) {
                Ok(flattened) => flattened,
                Err(e) => {
                    let err_msg = format!("DestinationNode error with flattening: {e}");
                    if let Err(send_err) = channels
                        .error_sender
                        .send((
                            node.id.to_string(),
                            node.node_type(),
                            err_msg,
                            None,
                            value_copy,
                        ))
                        .await
                    {
                        log::error!(
                            "[Pipeline] {} [inv={inv_id}]: DestinationNode failed sending errors for collection caused by: {send_err}",
                            metadata.pipeline_name
                        );
                        break;
                    }
                    continue;
                }
            };
        }
        if !record.is_null() && record.is_object() {
            if let Err(e) = crate::logs::handle_timestamp_for_value(&mut record, min_ts, max_ts) {
                let err_msg = format!("DestinationNode error handling timestamp: {e}");
                if let Err(send_err) = channels
                    .error_sender
                    .send((
                        node.id.to_string(),
                        node.node_type(),
                        err_msg,
                        None,
                        value_copy,
                    ))
                    .await
                {
                    log::error!(
                        "[Pipeline] {} [inv={inv_id}]: DestinationNode failed sending errors for collection caused by: {send_err}",
                        metadata.pipeline_name
                    );
                    break;
                }
                continue;
            }

            records.push(record);
            count += 1;
        }
    }
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: RemoteStream node processed {} records",
        metadata.pipeline_name,
        records.len()
    );
    if !records.is_empty() {
        // Group records by batch_key for routing to different remote streams
        let mut records_by_batch_key: HashMap<String, Vec<json::Value>> = HashMap::new();

        for record in records {
            // Extract batch_key from record, fallback to "default" if not present
            let batch_key = record
                .get("batch_key")
                .and_then(|v| v.as_str())
                .unwrap_or("default")
                .to_string();

            records_by_batch_key
                .entry(batch_key)
                .or_default()
                .push(record);
        }

        log::debug!(
            "[Pipeline] {} [inv={inv_id}]: Grouped records into {} batch keys",
            metadata.pipeline_name,
            records_by_batch_key.len()
        );

        // Process each batch_key group separately
        for (batch_key, batch_records) in records_by_batch_key {
            // The timer flush routes by this key, so it carries the pipeline's org, not the node's.
            let buffer_key = format!(
                "{}:{}:{}:{}:{}",
                metadata.pipeline_id,
                metadata.org_id,
                remote_stream.destination_name,
                batch_key,
                "remote"
            );

            // Add records to the accumulating buffer and check if we should flush
            let mut buffers = BATCH_BUFFERS.lock().await;
            let buffer = buffers
                .entry(buffer_key.clone())
                .or_insert_with(BatchBuffer::new);

            let initial_record_count = buffer.records.len();
            buffer.add_records(batch_records);

            log::debug!(
                "[Pipeline] {} [inv={inv_id}]: Added {} records to buffer for batch_key '{batch_key}', total: {} records, {} bytes",
                metadata.pipeline_name,
                buffer.records.len() - initial_record_count,
                buffer.records.len(),
                buffer.total_bytes
            );

            // Check if buffer should be flushed to WAL
            if buffer.should_flush() {
                let records_to_write = buffer.take_records();
                drop(buffers); // Release the lock before async operations

                log::debug!(
                    "[Pipeline] {} [inv={inv_id}]: Flushing buffer for batch_key '{}' - writing {} records to WAL",
                    metadata.pipeline_name,
                    batch_key,
                    records_to_write.len()
                );

                // Create remote stream configuration with batch_key routing
                let mut remote_stream_for_batch = remote_stream.clone();
                remote_stream_for_batch.org_id = metadata.org_id.clone().into();

                let records_len = records_to_write.len() as i64;

                let writer =
                    get_pipeline_wal_writer(&metadata.pipeline_id, remote_stream_for_batch).await?;
                match writer.write_wal(records_to_write).await {
                    Err(e) => {
                        let err_msg = format!(
                            "DestinationNode error persisting data for batch_key '{batch_key}' to be ingested externally: {e}"
                        );
                        if let Err(send_err) = channels
                            .error_sender
                            .send((node.id.to_string(), node.node_type(), err_msg, None, None))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: DestinationNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name,
                            );
                        }
                    }
                    Ok(data_size) => {
                        let data_size_mb = data_size as f64 / config::SIZE_IN_MB;
                        // Report remote destination usage after successful WAL write
                        if data_size_mb > 0.0 {
                            let req_stats = config::meta::self_reporting::usage::RequestStats {
                                size: data_size_mb,
                                records: records_len,
                                response_time: 0.0,
                                ..config::meta::self_reporting::usage::RequestStats::default()
                            };

                            usage_reporting::report_request_usage_stats(
                                req_stats,
                                &metadata.org_id,
                                &remote_stream.destination_name,
                                config::meta::stream::StreamType::Logs, // Default to Logs for remote destinations
                                config::meta::self_reporting::usage::UsageType::RemotePipeline,
                                0, // No additional functions for remote destination
                                chrono::Utc::now().timestamp_micros(),
                            )
                            .await;
                        }
                    }
                }
            } else {
                log::debug!(
                    "[Pipeline] {} [inv={inv_id}]: Buffer for batch_key '{batch_key}' not ready for flush, continuing to accumulate",
                    metadata.pipeline_name,
                );
            }
        }
    }
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: DestinationNode {} done processing {count} records",
        metadata.pipeline_name,
        metadata.node_idx
    );
    Ok(count)
}

async fn process_function_node(
    func_params: &config::meta::pipeline::components::FunctionParams,
    metadata: ProcessMetadata,
    node: &ExecutableNode,
    function_runtime: Option<CompiledFunctionRuntime>,
    mut channels: ProcessChannels,
    busy: &mut Duration,
) -> usize {
    let mut count: usize = 0;
    let cfg = config::get_config();
    let inv_id = metadata.inv_id.clone();
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: func node {} starts processing",
        metadata.pipeline_name,
        metadata.node_idx
    );

    if func_params.name.is_empty()
        && (func_params.raw_fn.is_none()
            || func_params.raw_fn.as_ref().is_some_and(|v| v.is_empty()))
    {
        let mut count = 0;
        while let Some(pipeline_item) = channels.receiver.recv().await {
            channels
                .send_input(&metadata, &node.id, &pipeline_item.record)
                .await;
            channels
                .send_output(&metadata, &node.id, &pipeline_item.record)
                .await;
            send_to_children(&mut channels.child_senders, pipeline_item, "FunctionNode").await;
            count += 1;
        }
        log::debug!(
            "[Pipeline] {} [inv={}]: skipped {count} records in function node {} due to empty function name",
            metadata.inv_id,
            metadata.pipeline_name,
            node.id
        );
        return count;
    }

    let mut vrl_runtime_state = crate::ingestion::init_functions_runtime();
    let stream_name = metadata
        .stream_name
        .clone()
        .unwrap_or_else(|| "pipeline".to_string());
    let mut result_array_records = Vec::new();
    while let Some(pipeline_item) = channels.receiver.recv().await {
        channels
            .send_input(&metadata, &node.id, &pipeline_item.record)
            .await;
        let PipelineItem {
            idx,
            mut record,
            mut flattened,
        } = pipeline_item;

        let value_copy = if metadata.return_value_for_error {
            Some(record.clone())
        } else {
            None
        };

        if let Some(runtime) = &function_runtime {
            // Handle flattening if required
            if func_params.after_flatten && !flattened && !record.is_null() && record.is_object() {
                let flatten_timer = Instant::now();
                let flatten_res =
                    flatten::flatten_with_level(record, cfg.limit.ingest_flatten_level);
                *busy += flatten_timer.elapsed();
                record = match flatten_res {
                    Ok(flattened) => flattened,
                    Err(e) => {
                        let err_msg = format!("FunctionNode error with flattening: {e}");
                        let err_msg = err_msg.get(0..500).unwrap_or(&err_msg);
                        if let Err(send_err) = channels
                            .error_sender
                            .send((
                                node.id.to_string(),
                                node.node_type(),
                                err_msg.to_owned(),
                                Some(func_params.name.to_owned()),
                                value_copy,
                            ))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name
                            );
                            break;
                        }
                        continue;
                    }
                };
            }

            // Match on function runtime type (VRL or JS)
            match runtime {
                CompiledFunctionRuntime::VRL(vrl_resolver, is_result_array) => {
                    if !is_result_array {
                        // Single record processing with VRL

                        let vrl_timer = Instant::now();
                        let (res, failure) = apply_vrl_fn_checked(
                            &mut vrl_runtime_state,
                            vrl_resolver,
                            record,
                            &metadata.org_id,
                            std::slice::from_ref(&stream_name),
                        );
                        *busy += vrl_timer.elapsed();
                        record = match failure {
                            None => res,
                            // an intentional `abort` drops the row and is not an error
                            Some(failure) if failure.is_aborted() && metadata.drop_on_abort => {
                                count += 1;
                                continue;
                            }
                            Some(failure) => {
                                let error = failure.into_detail();
                                let err_msg = format!(
                                    "FunctionNode VRL error: {}",
                                    error.get(0..500).unwrap_or(&error)
                                );
                                if let Err(send_err) = channels
                                    .error_sender
                                    .send((
                                        node.id.to_string(),
                                        node.node_type(),
                                        err_msg.to_owned(),
                                        Some(func_params.name.to_owned()),
                                        value_copy,
                                    ))
                                    .await
                                {
                                    log::error!(
                                        "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                                        metadata.pipeline_name
                                    );
                                    break;
                                }
                                res
                            }
                        };
                        flattened = false; // since apply_vrl_fn can produce unflattened data
                        channels.send_output(&metadata, &node.id, &record).await;
                        send_to_children(
                            &mut channels.child_senders,
                            PipelineItem {
                                idx,
                                record,
                                flattened,
                            },
                            "FunctionNode",
                        )
                        .await;
                    } else {
                        // Result array mode - collect records
                        result_array_records.push(record);
                    }
                }
                CompiledFunctionRuntime::JS(js_config, is_result_array) => {
                    if !is_result_array {
                        // Single record processing with JS
                        let js_timer = Instant::now();
                        let js_res = apply_js_fn_off_worker(
                            js_config,
                            record,
                            &metadata.org_id,
                            std::slice::from_ref(&stream_name),
                        );
                        *busy += js_timer.elapsed();
                        record = match js_res {
                            (res, None) => res,
                            (res, Some(error)) => {
                                let err_msg = format!(
                                    "FunctionNode JS error: {}",
                                    error.get(0..500).unwrap_or(&error)
                                );
                                if let Err(send_err) = channels
                                    .error_sender
                                    .send((
                                        node.id.to_string(),
                                        node.node_type(),
                                        err_msg.to_owned(),
                                        Some(func_params.name.to_owned()),
                                        value_copy,
                                    ))
                                    .await
                                {
                                    log::error!(
                                        "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                                        metadata.pipeline_name
                                    );
                                    break;
                                }
                                res
                            }
                        };
                        flattened = false; // since JS functions can produce unflattened data
                        channels.send_output(&metadata, &node.id, &record).await;
                        send_to_children(
                            &mut channels.child_senders,
                            PipelineItem {
                                idx,
                                record,
                                flattened,
                            },
                            "FunctionNode",
                        )
                        .await;
                    } else {
                        // Result array mode - collect records
                        result_array_records.push(record);
                    }
                }
            }
        }
        count += 1;
    }
    if !result_array_records.is_empty()
        && let Some(runtime) = &function_runtime
    {
        let value_copy = if metadata.return_value_for_error {
            Some(Value::Array(result_array_records.clone()))
        } else {
            None
        };
        match runtime {
            CompiledFunctionRuntime::VRL(vrl_resolver, true) => {
                // VRL result array processing
                let vrl_arr_timer = Instant::now();
                let (res, failure) = apply_vrl_fn_checked(
                    &mut vrl_runtime_state,
                    vrl_resolver,
                    json::Value::Array(result_array_records),
                    &metadata.org_id,
                    std::slice::from_ref(&stream_name),
                );
                *busy += vrl_arr_timer.elapsed();
                let result = match failure {
                    None => res,
                    Some(failure) if failure.is_aborted() && metadata.drop_on_abort => {
                        return count;
                    }
                    Some(failure) => {
                        let error = failure.into_detail();
                        let err_msg = format!(
                            "FunctionNode VRL result array error: {}",
                            error.get(0..500).unwrap_or(&error)
                        );
                        if let Err(send_err) = channels
                            .error_sender
                            .send((
                                node.id.to_string(),
                                node.node_type(),
                                err_msg.to_owned(),
                                Some(func_params.name.to_owned()),
                                value_copy,
                            ))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name
                            );
                            return count;
                        }
                        res
                    }
                };
                let Some(result_arr) = result.as_array() else {
                    if let Err(send_err) = channels
                        .error_sender
                        .send((
                            node.id.to_string(),
                            node.node_type(),
                            "FunctionNode VRL result array error: the function must return an array"
                                .to_string(),
                            Some(func_params.name.to_owned()),
                            None,
                        ))
                        .await
                    {
                        log::error!(
                            "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                            metadata.pipeline_name
                        );
                    }
                    return count;
                };
                // since apply_vrl_fn can produce unflattened data
                for record in result_arr.iter() {
                    // use usize::MAX as a flag to disregard original_value
                    channels.send_output(&metadata, &node.id, record).await;
                    send_to_children(
                        &mut channels.child_senders,
                        PipelineItem {
                            idx: usize::MAX,
                            record: record.clone(),
                            flattened: false,
                        },
                        "FunctionNode",
                    )
                    .await;
                }
            }
            CompiledFunctionRuntime::JS(js_config, true) => {
                // JS result array processing
                let js_arr_timer = Instant::now();
                let js_arr_res = apply_js_fn_off_worker(
                    js_config,
                    json::Value::Array(result_array_records),
                    &metadata.org_id,
                    std::slice::from_ref(&stream_name),
                );
                *busy += js_arr_timer.elapsed();
                let result = match js_arr_res {
                    (res, None) => res,
                    (res, Some(error)) => {
                        let err_msg = format!(
                            "FunctionNode JS result array error: {}",
                            error.get(0..500).unwrap_or(&error)
                        );
                        if let Err(send_err) = channels
                            .error_sender
                            .send((
                                node.id.to_string(),
                                node.node_type(),
                                err_msg.to_owned(),
                                Some(func_params.name.to_owned()),
                                value_copy,
                            ))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: FunctionNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name
                            );
                            return count;
                        }
                        res
                    }
                };
                // Process result array
                if let Some(result_arr) = result.as_array() {
                    for record in result_arr.iter() {
                        // use usize::MAX as a flag to disregard original_value
                        channels.send_output(&metadata, &node.id, record).await;
                        send_to_children(
                            &mut channels.child_senders,
                            PipelineItem {
                                idx: usize::MAX,
                                record: record.clone(),
                                flattened: false,
                            },
                            "FunctionNode",
                        )
                        .await;
                    }
                }
            }
            _ => {
                // Shouldn't happen (is_result_array is false)
                log::error!(
                    "[Pipeline] {} [inv={inv_id}]: Function node has result_array_records but runtime is not in result array mode",
                    metadata.pipeline_name,
                );
            }
        }
    }
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: func node {} done processing {count} records",
        metadata.pipeline_name,
        metadata.node_idx
    );

    count
}

/// `apply_js_fn`, run where its synchronous eval cannot stall the other tasks on this worker.
fn apply_js_fn_off_worker(
    js_config: &JSRuntimeConfig,
    record: json::Value,
    org_id: &str,
    stream_name: &[String],
) -> (json::Value, Option<String>) {
    tokio::task::block_in_place(|| apply_js_fn(js_config, record, org_id, stream_name))
}

async fn process_condition_node(
    condition_params: &config::meta::pipeline::components::ConditionParams,
    metadata: ProcessMetadata,
    node: &ExecutableNode,
    mut channels: ProcessChannels,
    busy: &mut Duration,
) -> usize {
    let mut count: usize = 0;
    let cfg = config::get_config();
    let inv_id = metadata.inv_id.clone();
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: cond node {} starts processing",
        metadata.pipeline_name,
        metadata.node_idx
    );
    let mut total_received: usize = 0;
    while let Some(pipeline_item) = channels.receiver.recv().await {
        channels
            .send_input(&metadata, &node.id, &pipeline_item.record)
            .await;
        total_received += 1;
        let PipelineItem {
            idx,
            mut record,
            mut flattened,
        } = pipeline_item;

        let value_copy = if metadata.return_value_for_error {
            Some(record.clone())
        } else {
            None
        };

        // value must be flattened before condition params can take effect
        if metadata.flatten_records && !flattened && !record.is_null() && record.is_object() {
            let flatten_timer = Instant::now();
            let flatten_res = flatten::flatten_with_level(record, cfg.limit.ingest_flatten_level);
            *busy += flatten_timer.elapsed();
            record = match flatten_res {
                Ok(flattened) => flattened,
                Err(e) => {
                    let err_msg = format!("ConditionNode error with flattening: {e}");
                    if let Err(send_err) = channels
                        .error_sender
                        .send((
                            node.id.to_string(),
                            node.node_type(),
                            err_msg,
                            None,
                            value_copy,
                        ))
                        .await
                    {
                        log::error!(
                            "[Pipeline] {} [inv={inv_id}]: ConditionNode failed sending errors for collection caused by: {send_err}",
                            metadata.pipeline_name
                        );
                        break;
                    }
                    continue;
                }
            };
            flattened = true;
        }

        // A null / non-object record means an upstream function filtered it out
        // (e.g. VRL `. = null`). Skip it: it can't satisfy any condition and
        // `as_object().unwrap()` below would panic on a null.
        if !record.is_object() {
            continue;
        }

        // Evaluate based on condition version
        let eval_timer = Instant::now();
        let passes = match condition_params {
            config::meta::pipeline::components::ConditionParams::V1 { conditions } => {
                // v1: Use tree-based ConditionList evaluation
                conditions.evaluate(record.as_object().unwrap())
            }
            config::meta::pipeline::components::ConditionParams::V2 { conditions } => {
                // v2: Use linear ConditionGroup evaluation
                conditions.evaluate(record.as_object().unwrap())
            }
        };
        *busy += eval_timer.elapsed();

        // only send to children when passing all condition evaluations
        if passes {
            channels.send_output(&metadata, &node.id, &record).await;
            send_to_children(
                &mut channels.child_senders,
                PipelineItem {
                    idx,
                    record,
                    flattened,
                },
                "ConditionNode",
            )
            .await;
            count += 1;
        }
    }
    log::info!(
        "[Pipeline] {} [inv={inv_id}]: cond node {} done: received={total_received}, passed={count} records",
        metadata.pipeline_name,
        metadata.node_idx,
    );
    count
}

/// A bare routed count of 0 cannot be told apart from "no records arrived", so drops
/// are counted separately.
#[derive(Debug, Default, PartialEq)]
struct BranchOutcome {
    routed: usize,
    dropped: usize,
}

async fn process_branch_node(
    branch_params: &config::meta::pipeline::components::BranchParams,
    metadata: ProcessMetadata,
    node: &ExecutableNode,
    mut channels: ProcessChannels,
    mut handle_routes: Vec<(String, Vec<Sender<PipelineItem>>)>,
    busy: &mut Duration,
) -> BranchOutcome {
    let mut outcome = BranchOutcome::default();
    let cfg = config::get_config();
    let inv_id = metadata.inv_id.clone();
    log::debug!(
        "[Pipeline] {} [inv={inv_id}]: branch node {} starts processing",
        metadata.pipeline_name,
        metadata.node_idx
    );
    let mut total_received: usize = 0;
    while let Some(pipeline_item) = channels.receiver.recv().await {
        channels
            .send_input(&metadata, &node.id, &pipeline_item.record)
            .await;
        total_received += 1;
        let PipelineItem {
            idx,
            mut record,
            mut flattened,
        } = pipeline_item;

        let value_copy = if metadata.return_value_for_error {
            Some(record.clone())
        } else {
            None
        };

        // value must be flattened before conditions can take effect
        if metadata.flatten_records && !flattened && !record.is_null() && record.is_object() {
            let flatten_timer = Instant::now();
            let flatten_res = flatten::flatten_with_level(record, cfg.limit.ingest_flatten_level);
            *busy += flatten_timer.elapsed();
            record = match flatten_res {
                Ok(flattened) => flattened,
                Err(e) => {
                    let err_msg = format!("BranchNode error with flattening: {e}");
                    if let Err(send_err) = channels
                        .error_sender
                        .send((
                            node.id.to_string(),
                            node.node_type(),
                            err_msg,
                            None,
                            value_copy,
                        ))
                        .await
                    {
                        log::error!(
                            "[Pipeline] {} [inv={inv_id}]: BranchNode failed sending errors for collection caused by: {send_err}",
                            metadata.pipeline_name
                        );
                        break;
                    }
                    continue;
                }
            };
            flattened = true;
        }

        // a null / non-object record was filtered out upstream and can satisfy no case
        if !record.is_object() {
            continue;
        }

        // first match wins: the record leaves via exactly one handle
        let eval_timer = Instant::now();
        let mut matched_handle: Option<&str> = None;
        for case in &branch_params.cases {
            let passes = match &case.conditions {
                Some(config::meta::pipeline::components::ConditionParams::V1 { conditions }) => {
                    conditions.evaluate(record.as_object().unwrap())
                }
                Some(config::meta::pipeline::components::ConditionParams::V2 { conditions }) => {
                    conditions.evaluate(record.as_object().unwrap())
                }
                // a rule-less draft arm matches nothing, or it would starve every arm below it
                None => false,
            };
            if passes {
                matched_handle = Some(case.handle.as_str());
                break;
            }
        }
        *busy += eval_timer.elapsed();

        let target_handle = matched_handle.or(branch_params.else_handle.as_deref());
        let Some(target_handle) = target_handle else {
            outcome.dropped += 1;
            continue;
        };

        let Some((_, senders)) = handle_routes
            .iter_mut()
            .find(|(handle, _)| handle == target_handle)
        else {
            // a handle with no outgoing edge is a dead end, not an error
            outcome.dropped += 1;
            continue;
        };

        channels.send_output(&metadata, &node.id, &record).await;
        send_to_children(
            senders,
            PipelineItem {
                idx,
                record,
                flattened,
            },
            "BranchNode",
        )
        .await;
        outcome.routed += 1;
    }
    log::info!(
        "[Pipeline] {} [inv={inv_id}]: branch node {} done: received={total_received}, routed={}, dropped={}",
        metadata.pipeline_name,
        metadata.node_idx,
        outcome.routed,
        outcome.dropped,
    );
    outcome
}

/// Hands a dropped record's error to the collector; true when the collector is gone.
#[allow(clippy::type_complexity)]
async fn report_leaf_error(
    (pipeline_name, inv_id): (&str, &str),
    node: &ExecutableNode,
    error_sender: &Sender<(String, String, String, Option<String>, Option<Value>)>,
    err_msg: String,
    value: Option<Value>,
) -> bool {
    log::warn!("[Pipeline] {pipeline_name} [inv={inv_id}]: {err_msg}");
    let sent = error_sender
        .send((node.id.to_string(), node.node_type(), err_msg, None, value))
        .await;
    if let Err(send_err) = &sent {
        log::error!(
            "[Pipeline] {pipeline_name} [inv={inv_id}]: LeafNode failed sending errors for collection caused by: {send_err}",
        );
    }
    sent.is_err()
}

/// The pipeline error of a failed cross-type ingestion (`status` None: no response). [pure]
fn cross_type_ingest_error(
    (pipeline_id, pipeline_name): (&str, &str),
    (node_id, node_type): (&str, &str),
    source: StreamParams,
    destination: &StreamParams,
    status: Option<i32>,
    timestamp: i64,
) -> Option<ErrorData> {
    let outcome = match status {
        Some(200) => return None,
        Some(code) => format!(" (status {code})"),
        None => ": request error".to_string(),
    };
    let mut error = PipelineError::new(pipeline_id, pipeline_name);
    error.add_node_error(
        node_id.to_string(),
        node_type.to_string(),
        format!(
            "cross-type ingestion to {}:{} failed{outcome}",
            destination.stream_type, destination.stream_name
        ),
        None,
        None,
    );
    Some(ErrorData {
        _timestamp: timestamp,
        stream_params: source,
        error_source: ErrorSource::Pipeline(error),
    })
}

async fn process_stream_node(
    stream_params: &StreamParams,
    metadata: ProcessMetadata,
    node: &ExecutableNode,
    mut channels: ProcessChannels,
    busy: &mut Duration,
) -> usize {
    let cfg = config::get_config();
    let mut count: usize = 0;
    let inv_id = metadata.inv_id;
    if node.children.is_empty() {
        log::debug!(
            "[Pipeline] {} [inv={inv_id}]: Leaf node {} starts processing (stream={}:{})",
            metadata.pipeline_name,
            metadata.node_idx,
            stream_params.stream_type,
            stream_params.stream_name,
        );
        // leaf node: `result_sender` guaranteed to be Some()
        let result_sender = channels.result_sender.unwrap();
        let is_cross_type = stream_params.stream_type != metadata.source_stream_type;
        let ingest_here = is_cross_type && metadata.ingest_other_types;
        let mut cross_type_records: Vec<Value> = Vec::new();

        while let Some(pipeline_item) = channels.receiver.recv().await {
            let PipelineItem {
                idx,
                mut record,
                flattened,
            } = pipeline_item;

            let value_copy = if metadata.return_value_for_error {
                Some(record.clone())
            } else {
                None
            };

            // pipeline-only node: never gated on flatten_records, ingest always flattens
            if !flattened && !record.is_null() && record.is_object() {
                let flatten_timer = Instant::now();
                let flatten_res =
                    flatten::flatten_with_level(record, cfg.limit.ingest_flatten_level);
                *busy += flatten_timer.elapsed();
                record = match flatten_res {
                    Ok(flattened) => flattened,
                    Err(e) => {
                        let err_msg = format!("LeafNode error with flattening: {e}");
                        if let Err(send_err) = channels
                            .error_sender
                            .send((
                                node.id.to_string(),
                                node.node_type(),
                                err_msg,
                                None,
                                value_copy,
                            ))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: LeafNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name,
                            );
                            break;
                        }
                        continue;
                    }
                };
            }

            // A null / non-object record means an upstream function filtered it
            // out (e.g. VRL `. = null`). Drop it instead of forwarding to the
            // destination, where it would fail at handle_timestamp with
            // "Value is not an object" and inflate the failed count.
            if !record.is_object() {
                continue;
            }

            let mut destination_stream = stream_params.clone();
            if destination_stream.stream_name.contains("{") {
                match resolve_stream_name(&destination_stream.stream_name, &record) {
                    Ok(stream_name) if !stream_name.is_empty() => {
                        destination_stream.stream_name = if cfg.common.skip_formatting_stream_name {
                            stream_name.into()
                        } else {
                            format_stream_name(stream_name).into()
                        }
                    }
                    resolve_res => {
                        let err_msg = if let Err(e) = resolve_res {
                            format!(
                                "Dynamic stream name detected in destination, but failed to resolve due to {e}. Record dropped"
                            )
                        } else {
                            "Dynamic Stream Name resolved to empty. Record dropped".to_string()
                        };
                        log::warn!(
                            "[Pipeline] {} [inv={inv_id}]: {err_msg}",
                            metadata.pipeline_name
                        );
                        if let Err(send_err) = channels
                            .error_sender
                            .send((
                                node.id.to_string(),
                                node.node_type(),
                                err_msg,
                                None,
                                value_copy,
                            ))
                            .await
                        {
                            log::error!(
                                "[Pipeline] {} [inv={inv_id}]: LeafNode failed sending errors for collection caused by: {send_err}",
                                metadata.pipeline_name
                            );
                            break;
                        }
                        continue;
                    }
                }
            }

            let written = [&destination_stream.stream_name, &stream_params.stream_name];
            if let Some(internal) = written.into_iter().find(|name| {
                is_forbidden_destination(&metadata.source_stream_name, name, is_cross_type)
            }) {
                let err_msg =
                    format!("Destination {internal} is an internal stream. Record dropped");
                if report_leaf_error(
                    (&metadata.pipeline_name, &inv_id),
                    node,
                    &channels.error_sender,
                    err_msg,
                    value_copy,
                )
                .await
                {
                    break;
                }
                continue;
            }

            if ingest_here {
                cross_type_records.push(record);
            } else {
                if let Err(send_err) = result_sender.send((idx, destination_stream, record)).await {
                    log::error!(
                        "[Pipeline] {} [inv={inv_id}]: LeafNode errors sending result for collection caused by: {send_err}",
                        metadata.pipeline_name
                    );
                    break;
                }
            }
            count += 1;
        }

        // For cross-type destinations, spawn ingestion as background task
        // so it doesn't block the primary pipeline path
        if !cross_type_records.is_empty() {
            let record_count = cross_type_records.len();
            let dest_stream_type = stream_params.stream_type.to_string();
            let dest_stream_name = stream_params.stream_name.to_string();
            let org = metadata.org_id.to_string();
            let pl_name = metadata.pipeline_name.clone();
            let pl_id = metadata.pipeline_id.clone();
            let node_ref = (node.id.clone(), node.node_type());
            let source = StreamParams::new(
                &metadata.org_id,
                &metadata.source_stream_name,
                metadata.source_stream_type,
            );
            let destination = stream_params.clone();
            let node_idx = metadata.node_idx;
            let inv = inv_id.clone();
            log::debug!(
                "[Pipeline] {pl_name} [inv={inv_id}]: LeafNode {node_idx} spawning background ingestion for {record_count} cross-type records to {dest_stream_type}:{dest_stream_name}",
            );
            tokio::spawn(async move {
                let req = cluster_rpc::IngestionRequest {
                    org_id: org,
                    stream_name: dest_stream_name.clone(),
                    stream_type: dest_stream_type.clone(),
                    data: Some(cluster_rpc::IngestionData::from(cross_type_records)),
                    ingestion_type: Some(cluster_rpc::IngestionType::Json.into()),
                    metadata: None,
                };
                let status = match crate::ingestion::ingestion_service::ingest(req).await {
                    Ok(resp) if resp.status_code == 200 => {
                        log::debug!(
                            "[Pipeline] {pl_name} [inv={inv}]: cross-type ingestion successful to {dest_stream_type}:{dest_stream_name}, records: {record_count}",
                        );
                        Some(resp.status_code)
                    }
                    Ok(resp) => {
                        log::error!(
                            "[Pipeline] {pl_name} [inv={inv}]: cross-type ingestion failed (status={}): {}",
                            resp.status_code,
                            resp.message,
                        );
                        Some(resp.status_code)
                    }
                    Err(e) => {
                        log::error!(
                            "[Pipeline] {pl_name} [inv={inv}]: cross-type ingestion error: {e}"
                        );
                        None
                    }
                };
                if let Some(error) = cross_type_ingest_error(
                    (&pl_id, &pl_name),
                    (&node_ref.0, &node_ref.1),
                    source,
                    &destination,
                    status,
                    Utc::now().timestamp_micros(),
                ) {
                    publish_error(error).await;
                }
            });
        }

        log::info!(
            "[Pipeline] {} [inv={inv_id}] : LeafNode {} done processing {count} records (stream={}:{})",
            metadata.pipeline_name,
            metadata.node_idx,
            stream_params.stream_type,
            stream_params.stream_name
        );
    } else {
        log::debug!(
            "[Pipeline] {} [inv={inv_id}]: source node {} starts processing",
            metadata.pipeline_name,
            metadata.node_idx
        );
        // source stream node: send received record to all its children
        while let Some(item) = channels.receiver.recv().await {
            send_to_children(&mut channels.child_senders, item, "StreamNode").await;
            count += 1;
        }
        log::debug!(
            "[Pipeline] {} [inv={inv_id}] : source node {} done processing {count} records",
            metadata.pipeline_name,
            metadata.node_idx
        );
    }
    count
}

#[cfg(feature = "enterprise")]
async fn drain_destination_node_with_error(
    metadata: &ProcessMetadata,
    channels: &mut ProcessChannels,
    node: &ExecutableNode,
    message: String,
) -> Result<usize, anyhow::Error> {
    while let Some(pipeline_item) = channels.receiver.recv().await {
        channels
            .send_input(metadata, &node.id, &pipeline_item.record)
            .await;
    }
    if let Err(send_err) = channels
        .error_sender
        .send((node.id.to_string(), node.node_type(), message, None, None))
        .await
    {
        log::error!(
            "[Workflow] {} [inv={}]: destination node failed sending error for collection caused by: {send_err}",
            metadata.pipeline_name,
            metadata.inv_id,
        );
    }
    Ok(0)
}

#[cfg(feature = "enterprise")]
async fn process_destination_node(
    metadata: ProcessMetadata,
    mut channels: ProcessChannels,
    node: &ExecutableNode,
    destination: &WorkflowDestination,
) -> Result<usize, anyhow::Error> {
    if destination.destination_id.is_empty() {
        // drafts leave destinations unset on purpose; input-with-no-error renders as skipped
        let mut count = 0usize;
        while let Some(pipeline_item) = channels.receiver.recv().await {
            channels
                .send_input(&metadata, &node.id, &pipeline_item.record)
                .await;
            count += 1;
        }
        log::info!(
            "[Workflow] {} [inv={}]: destination node {} has no destination set, {count} records not dispatched",
            metadata.pipeline_name,
            metadata.inv_id,
            node.id,
        );
        return Ok(count);
    }

    // Validation only: a suppressed run drops this and returns before any dispatch code.
    let resolved = crate::alerts::destinations::get_with_template(
        &metadata.org_id,
        &destination.destination_id,
    )
    .await;

    let resolved = match resolved {
        Ok(v) => v,
        Err(e) => {
            return drain_destination_node_with_error(
                &metadata,
                &mut channels,
                node,
                format!(
                    "Destination \"{}\" could not be resolved: {e}. It may have been renamed or deleted.",
                    destination.destination_id
                ),
            )
            .await;
        }
    };

    if metadata.suppress_destinations {
        drop(resolved);
        let mut count = 0;
        while let Some(pipeline_item) = channels.receiver.recv().await {
            channels
                .send_input(&metadata, &node.id, &pipeline_item.record)
                .await;
            count += 1;
        }
        let preview = json::json!({
            "suppressed": true,
            "destination_id": destination.destination_id,
            "record_count": count,
        });
        channels.send_output(&metadata, &node.id, &preview).await;
        log::info!(
            "[Workflow] {} [inv={}]: destination {} suppressed for a test run, {count} records not dispatched",
            metadata.pipeline_name,
            metadata.inv_id,
            destination.destination_id,
        );
        return Ok(count);
    }

    let (dest, _) = resolved;

    let cfg = config::get_config();

    let mut data = Vec::new();
    while let Some(pipeline_item) = channels.receiver.recv().await {
        channels
            .send_input(&metadata, &node.id, &pipeline_item.record)
            .await;
        data.push(std::sync::Arc::new(pipeline_item.record));
    }

    if data.is_empty() {
        return Ok(0);
    }

    let data_count = data.len();

    match dest.module {
        Module::Alert { .. } => {
            if let Err(send_err) = channels
                .error_sender
                .send((
                    node.id.to_string(),
                    node.node_type(),
                    format!(
                        "destination {} is an alert destination and not not supported in workflows",
                        destination.destination_id
                    ),
                    None,
                    None,
                ))
                .await
            {
                log::error!(
                    "[Pipeline] {} [inv={}]: LeafNode failed sending errors for collection caused by: {send_err}",
                    metadata.pipeline_name,
                    metadata.inv_id,
                );
            }
            return Ok(0);
        }
        Module::Pipeline { endpoint } => {
            if let Err(e) =
                common::utils::ssrf_guard::SsrfGuard::validate_destination_url_with_config_async(
                    &endpoint.url,
                )
                .await
            {
                return drain_destination_node_with_error(
                    &metadata,
                    &mut channels,
                    node,
                    format!("Destination URL blocked by SSRF guard: {e}"),
                )
                .await;
            }
            let timeout = std::time::Duration::from_secs(cfg.pipeline.remote_request_timeout);
            let sent =
                send_pipeline_batch(&metadata, &dest.name, &endpoint, &data, timeout).await?;
            match sent {
                BatchSent::Delivered(body) => {
                    channels
                        .send_output(&metadata, &node.id, &body.into())
                        .await;
                }
                BatchSent::Failed(error) => {
                    let data_copy: Vec<_> = data.into_iter().map(|v| v.as_ref().clone()).collect();
                    if let Err(send_err) = channels
                        .error_sender
                        .send((
                            node.id.to_string(),
                            node.node_type(),
                            error,
                            None,
                            Some(Value::Array(data_copy)),
                        ))
                        .await
                    {
                        log::error!(
                            "[Pipeline] {} [inv={}]: LeafNode failed sending errors for collection caused by: {send_err}",
                            metadata.inv_id,
                            metadata.pipeline_name
                        );
                    }
                    return Ok(0);
                }
            }
        }
    }
    Ok(data_count)
}

/// One batch to pipeline destination `name`, its URL and header refs resolved for this send only.
#[cfg(feature = "enterprise")]
async fn send_pipeline_batch(
    metadata: &ProcessMetadata,
    name: &str,
    endpoint: &config::meta::destinations::Endpoint,
    data: &[std::sync::Arc<Value>],
    timeout: std::time::Duration,
) -> Result<BatchSent, anyhow::Error> {
    use crate::alerts::notifications::secret_headers;
    match secret_headers::resolve(&metadata.org_id, name, endpoint).await {
        Err(refused) => Ok(BatchSent::Failed(refused.to_string())),
        Ok(None) => post_pipeline_batch(metadata, endpoint, None, data, timeout).await,
        Ok(Some((resolved, values))) => {
            let values = std::sync::Arc::new(values);
            let post =
                post_pipeline_batch(metadata, &resolved, Some(values.redactor()), data, timeout);
            secret_headers::scoped(&values, post).await
        }
    }
}

/// Posts one batch; `redactor` hides the values `endpoint` carries in what comes back.
#[cfg(any(feature = "enterprise", test))]
async fn post_pipeline_batch(
    metadata: &ProcessMetadata,
    endpoint: &config::meta::destinations::Endpoint,
    redactor: Option<&infra::redact::Redactor>,
    data: &[std::sync::Arc<Value>],
    timeout: std::time::Duration,
) -> Result<BatchSent, anyhow::Error> {
    let hidden = |text: String| match redactor {
        Some(redactor) => redactor.redact(&text),
        None => text,
    };
    let (client, target) = match destination_http_client(endpoint, timeout) {
        Ok(found) => found,
        Err(e) => return Ok(BatchSent::Failed(hidden(e))),
    };
    let op_fmt = endpoint.output_format.clone().unwrap_or_default();
    let mut req = destination_request(&client, &endpoint.method, target.url().clone())
        .header("Content-type", op_fmt.get_content_type());
    for (name, val) in endpoint.headers.iter().flatten() {
        req = req.header(name, val);
    }
    let send = req
        .body(op_fmt.get_body_from_data(data, &endpoint.metadata))
        .send();
    let res = match metadata.cancel.as_ref() {
        Some(cancel) => tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(RunCancelled.into()),
            res = send => res,
        },
        None => send.await,
    };
    Ok(match res {
        Err(e) => BatchSent::Failed(hidden(e.without_url().to_string())),
        Ok(res) if !res.status().is_success() => BatchSent::Failed(
            http_step_error(res, metadata.status_only_http_errors, redactor).await,
        ),
        Ok(res) => {
            BatchSent::Delivered(read_body_capped(res, DESTINATION_BODY_ECHO_LIMIT, redactor).await)
        }
    })
}

/// The client for `endpoint` and the URL it posts to; a rendered URL gets a no-redirect client.
#[cfg(any(feature = "enterprise", test))]
fn destination_http_client(
    endpoint: &config::meta::destinations::Endpoint,
    timeout: std::time::Duration,
) -> Result<
    (
        reqwest::Client,
        crate::alerts::notifications::secret_headers::Target,
    ),
    String,
> {
    // The client's DNS guard never sees a literal IP, so the URL is checked here.
    config::utils::ssrf_guard::SsrfGuard::validate_destination_url_with_config(&endpoint.url)?;
    let target = crate::alerts::notifications::secret_headers::target(endpoint)
        .map_err(|e| e.to_string())?;
    let client = target
        .client(
            reqwest::Client::builder()
                .timeout(timeout)
                .danger_accept_invalid_certs(endpoint.skip_tls_verify),
        )
        .map_err(|e| e.to_string())?;
    Ok((client, target))
}

#[cfg(any(feature = "enterprise", test))]
fn destination_request(
    client: &reqwest::Client,
    method: &config::meta::destinations::HTTPType,
    url: impl reqwest::IntoUrl,
) -> reqwest::RequestBuilder {
    use config::meta::destinations::HTTPType;
    match method {
        HTTPType::POST => client.post(url),
        HTTPType::PUT => client.put(url),
        HTTPType::GET => client.get(url),
    }
}

/// A failed HTTP step's error; a test run gets the status only, as its response never shows the
/// body.
#[cfg(any(feature = "enterprise", test))]
async fn http_step_error(
    res: reqwest::Response,
    status_only: bool,
    redactor: Option<&infra::redact::Redactor>,
) -> String {
    let status = res.status();
    if status_only {
        return format!("The HTTP step answered with HTTP {}", status.as_u16());
    }
    let body = read_body_capped(res, DESTINATION_BODY_ECHO_LIMIT, redactor).await;
    format!(
        "Error status : {} ; body : {body}",
        status.canonical_reason().unwrap_or(status.as_str())
    )
}

/// Empty for a peer only the operator allowlist admits, since node outputs and errors reach users.
/// With a `redactor` it reads past `limit`, so a value the cut would split is hidden whole.
#[cfg(any(feature = "enterprise", test))]
async fn read_body_capped(
    mut res: reqwest::Response,
    limit: usize,
    redactor: Option<&infra::redact::Redactor>,
) -> String {
    if config::utils::ssrf_guard::admitted_only_by_allowlist(&res) {
        return String::new();
    }
    let read_to = if redactor.is_some() { limit * 2 } else { limit };
    let mut buf = Vec::new();
    while buf.len() < read_to {
        match res.chunk().await {
            Ok(Some(chunk)) => buf.extend_from_slice(&chunk),
            Ok(None) => break,
            Err(e) => return e.to_string(),
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let text = redactor.map_or_else(|| text.to_string(), |r| r.redact(&text));
    config::meta::db_normalizer::truncate_at_boundary(&text, limit).to_string()
}

/// Writes due buffers (all when forced) to the WAL. [weak: drops buffers whose writer is gone]
#[cfg(feature = "enterprise")]
pub async fn flush_all_buffers(force: bool) -> Result<(), anyhow::Error> {
    let mut buffers = BATCH_BUFFERS.lock().await;

    for (key, records_to_write) in take_due_records(&mut buffers, force) {
        // buffer key: pipeline_id:org_id:destination_name:batch_key:remote
        let key_parts = key.split(":").collect::<Vec<&str>>();
        let pipeline_id = key_parts[0];
        let org_id = key_parts[1];
        let destination_name = key_parts[2];
        let batch_key = key_parts[3];

        log::debug!(
            "[Pipeline]: Flushing buffer for batch_key '{}' - writing {} records to WAL",
            batch_key,
            records_to_write.len()
        );

        let remote_stream_for_batch = config::meta::stream::RemoteStreamParams {
            org_id: org_id.to_string().into(),
            destination_name: destination_name.to_string().into(),
        };

        let records_len = records_to_write.len();

        let writer = match get_pipeline_wal_writer(pipeline_id, remote_stream_for_batch).await {
            Ok(writer) => writer,
            Err(e) => {
                log::error!(
                    "DestinationNode error getting the WAL writer for batch_key '{batch_key}', dropping {records_len} buffered records: {e}"
                );
                buffers.remove(&key);
                continue;
            }
        };
        match writer.write_wal(records_to_write).await {
            Err(e) => {
                let err_msg = format!(
                    "DestinationNode error persisting data for batch_key '{batch_key}' to be ingested externally: {e}"
                );
                log::error!("{err_msg}");
            }
            Ok(data_size) => {
                let data_size_mb = data_size as f64 / config::SIZE_IN_MB;

                // Report remote destination usage after successful WAL write
                if data_size_mb > 0.0 {
                    let req_stats = config::meta::self_reporting::usage::RequestStats {
                        size: data_size_mb,
                        records: records_len as i64,
                        response_time: 0.0,
                        ..config::meta::self_reporting::usage::RequestStats::default()
                    };

                    usage_reporting::report_request_usage_stats(
                        req_stats,
                        org_id,
                        destination_name,
                        config::meta::stream::StreamType::Logs, /* Default to Logs for
                                                                 * remote destination */
                        config::meta::self_reporting::usage::UsageType::RemotePipeline,
                        0, // No additional functions for remote destination
                        chrono::Utc::now().timestamp_micros(),
                    )
                    .await;
                }
            }
        }
    }
    drop(buffers); // Release the lock before async operations

    Ok(())
}

/// Empties every due buffer (all when forced) and returns the non-empty takes. [no-fail]
#[cfg(feature = "enterprise")]
fn take_due_records(
    buffers: &mut HashMap<String, BatchBuffer>,
    force: bool,
) -> Vec<(String, Vec<json::Value>)> {
    buffers
        .iter_mut()
        .filter(|(_, buffer)| force || buffer.should_flush())
        // Taking from an idle buffer restarts its batching window without a writer lookup.
        .map(|(key, buffer)| (key.clone(), buffer.take_records()))
        .filter(|(_, records)| !records.is_empty())
        .collect()
}

async fn send_to_children(
    child_senders: &mut [Sender<PipelineItem>],
    item: PipelineItem,
    node_type: &str,
) {
    if child_senders.len() == 1 {
        // HACK to avoid cloning
        if let Err(send_err) = child_senders[0].send(item).await {
            log::error!(
                "[Pipeline]: {node_type} errors sending record to its children caused by: {send_err}"
            );
        }
    } else {
        for child_sender in child_senders.iter_mut() {
            if let Err(send_err) = child_sender.send(item.clone()).await {
                log::error!(
                    "[Pipeline]: {node_type} errors sending record to its children caused by: {send_err}"
                );
                break;
            }
        }
    }
}

fn topological_sort(node_map: &HashMap<String, ExecutableNode>) -> Result<Vec<String>> {
    let mut result = Vec::new();
    let mut visited = HashSet::new();
    let mut temp = HashSet::new();

    let graph: HashMap<String, Vec<String>> = node_map
        .iter()
        .map(|(k, v)| (k.clone(), v.children.clone()))
        .collect();

    for node in node_map.keys() {
        if let Err(e) = dfs(node, &graph, &mut visited, &mut temp, &mut result) {
            return Err(anyhow!(
                "[Pipeline] Error to topological sort the nodes in preparing execution: {}",
                e
            ));
        }
    }

    result.reverse();
    Ok(result)
}

fn dfs(
    current_node_id: &str,
    graph: &HashMap<String, Vec<String>>,
    visited: &mut HashSet<String>,
    temp: &mut HashSet<String>,
    result: &mut Vec<String>,
) -> Result<()> {
    if temp.contains(current_node_id) {
        return Err(anyhow!("Cyclical pipeline detected."));
    }
    if visited.contains(current_node_id) {
        return Ok(());
    }
    temp.insert(current_node_id.to_string());
    if let Some(neighbors) = graph.get(current_node_id) {
        for neighbor in neighbors {
            dfs(neighbor, graph, visited, temp, result)?;
        }
    }
    temp.remove(current_node_id);
    visited.insert(current_node_id.to_string());
    result.push(current_node_id.to_string());
    Ok(())
}

async fn get_transforms(org_id: &str, fn_name: &str) -> Result<Transform> {
    let func_key = format!("{org_id}/{fn_name}");
    if let Some(trans) = QUERY_FUNCTIONS.get(&func_key) {
        return Ok(trans.value().clone());
    }
    // get from database
    crate::db::functions::get(org_id, fn_name).await
}

fn resolve_stream_name(haystack: &str, record: &Value) -> Result<String> {
    // Fast path: if it's a complete pattern like "{field}", avoid regex
    // Check for no inner braces to avoid matching composite patterns like "{level}_{job}"
    if haystack.starts_with("{")
        && haystack.ends_with("}")
        && !haystack[1..haystack.len() - 1].contains('{')
        && !haystack[1..haystack.len() - 1].contains('}')
    {
        let field_name = &haystack[1..haystack.len() - 1];
        return match record.get(field_name) {
            Some(stream_name) => Ok(get_string_value(stream_name)),
            None => Err(anyhow!("Field name {field_name} not found in record")),
        };
    }

    // Slow path: handle partial matches using regex
    let mut result = String::with_capacity(haystack.len());
    let mut last_match = 0;
    for cap in DYNAMIC_STREAM_NAME_PATTERN.captures_iter(haystack) {
        let field_name = cap.get(1).unwrap().as_str();
        let full_match = cap.get(0).unwrap();

        // Add the text between the last match and this one
        result.push_str(&haystack[last_match..full_match.start()]);

        // Get and validate the field value
        match record.get(field_name) {
            Some(value) => result.push_str(&get_string_value(value)),
            None => return Err(anyhow!("Field name {field_name} not found in record")),
        }

        last_match = full_match.end();
    }
    result.push_str(&haystack[last_match..]);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        sync::{
            Arc,
            atomic::{AtomicU64, AtomicUsize, Ordering},
        },
    };

    use config::{
        meta::pipeline::components::{Edge, Node, PipelineSource},
        utils::json,
    };

    use super::*;

    /// Serializes tests on the process-wide `BATCH_BUFFERS`, since a forced flush clears every key.
    #[cfg(feature = "enterprise")]
    static BATCH_BUFFERS_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[test]
    fn test_my_regex() {
        let record = json::json!({
            "app_name": "o2",
            "container_name": "compactor",
            "value": 123
        });
        let ok_cases = vec![
            ("container_name", "container_name"),
            ("{container_name}", "compactor"),
            ("abc-{container_name}", "abc-compactor"),
            ("abc-{container_name}-xyz", "abc-compactor-xyz"),
            ("abc-{value}-xyz", "abc-123-xyz"),
            ("{value}", "123"),
            // Test composite patterns with multiple field references
            ("{app_name}_{container_name}", "o2_compactor"),
            ("{app_name}-{value}-{container_name}", "o2-123-compactor"),
        ];
        for (test, expected) in ok_cases {
            let result = resolve_stream_name(test, &record);
            assert!(result.is_ok());
            assert_eq!(result.unwrap(), expected);
        }
        let err1 = resolve_stream_name("{{value}}", &record);
        assert!(err1.is_err());
        let err1 = resolve_stream_name("{{eulav}}", &record);
        assert!(err1.is_err());
    }

    #[test]
    fn test_contains_llm_evaluation_node_detects_misclassified_eval_pipeline() {
        let mut node_map = HashMap::new();
        node_map.insert(
            "eval".to_string(),
            ExecutableNode {
                id: "eval".to_string(),
                node_data: NodeData::LlmEvaluation(
                    config::meta::pipeline::components::LlmEvaluationParams {
                        name: "eval-job".to_string(),
                        sampling_rate: 1.0,
                        scorers: Vec::new(),
                        job_id: Some("job-1".to_string()),
                        job_version: Some(1),
                        input_mapping: None,
                    },
                ),
                children: Vec::new(),
                is_disabled: false,
            },
        );
        let pipeline = ExecutablePipeline {
            id: "pipe-1".to_string(),
            version: 0,
            name: "__eval__job".to_string(),
            is_realtime: false,
            source_node_id: "input".to_string(),
            sorted_nodes: vec!["eval".to_string()],
            function_map: HashMap::new(),
            node_map,
            handle_children: HashMap::new(),
            kind: PipelineKind::User,
        };

        assert!(pipeline.contains_llm_evaluation_node());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_llm_evaluation_node_does_not_forward_downstream() {
        let params = config::meta::pipeline::components::LlmEvaluationParams {
            name: "eval-job".to_string(),
            sampling_rate: 1.0,
            scorers: Vec::new(),
            job_id: Some("job-1".to_string()),
            job_version: Some(1),
            input_mapping: None,
        };
        let metadata = ProcessMetadata {
            pipeline_id: "pipeline-1".to_string(),
            node_idx: 1,
            org_id: "org-1".to_string(),
            pipeline_name: "eval-pipeline".to_string(),
            pipeline_kind: PipelineKind::Evaluation,
            stream_name: Some("traces".to_string()),
            source_stream_name: "traces".to_string(),
            source_stream_type: StreamType::Traces,
            inv_id: "test".to_string(),
            print_event: false,
            leaf_dest_stream: None,
            return_value_for_error: false,
            drop_on_abort: false,
            suppress_destinations: false,
            status_only_http_errors: false,
            cancel: None,
            flatten_records: true,
            ingest_other_types: true,
        };
        let (input_tx, input_rx) = tokio::sync::mpsc::channel(1);
        let (child_tx, mut child_rx) = tokio::sync::mpsc::channel(1);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({
                    "span_id": "span-1",
                    "trace_id": "trace-1",
                }),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let count = process_llm_evaluation_node(
            &params,
            metadata,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![child_tx],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
        )
        .await;

        assert_eq!(count, 1);
        assert!(child_rx.try_recv().is_err());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_llm_evaluation_node_rejects_reserved_source_streams() {
        assert!(!is_allowed_eval_source(
            &PipelineKind::Evaluation,
            "_evaluator",
            StreamType::Traces
        ));
        assert!(!is_allowed_eval_source(
            &PipelineKind::Evaluation,
            "_llm_scores",
            StreamType::Traces
        ));
        assert!(!is_allowed_eval_source(
            &PipelineKind::Evaluation,
            "customer-logs",
            StreamType::Logs
        ));
        assert!(!is_allowed_eval_source(
            &PipelineKind::User,
            "customer-traces",
            StreamType::Traces
        ));
        assert!(is_allowed_eval_source(
            &PipelineKind::Evaluation,
            "customer-traces",
            StreamType::Traces
        ));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_llm_eval_sampling_prefers_span_identity() {
        let first_span = json::json!({
            "span_id": "span-a",
            "trace_id": "same-trace",
        });
        let second_span = json::json!({
            "span_id": "span-b",
            "trace_id": "same-trace",
        });
        let trace_only = json::json!({
            "trace_id": "same-trace",
        });

        assert_eq!(eval_sampling_key(&first_span, 0), "span-a");
        assert_eq!(eval_sampling_key(&second_span, 0), "span-b");
        assert_eq!(eval_sampling_key(&trace_only, 99), "same-trace");
    }

    // Test ExecutableNode
    #[test]
    fn test_executable_node_display_stream() {
        let node = ExecutableNode {
            id: "test_id".to_string(),
            node_data: NodeData::Stream(StreamParams::new("org1", "stream1", StreamType::Logs)),
            children: vec![],
            is_disabled: false,
        };
        assert_eq!(node.to_string(), "stream");
        assert_eq!(node.node_type(), "stream");
    }

    #[test]
    fn test_executable_node_display_function() {
        let node = ExecutableNode {
            id: "test_id".to_string(),
            node_data: NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: "test_function".to_string(),
                after_flatten: true,
                num_args: 1,
                raw_fn: None,
            }),
            children: vec![],
            is_disabled: false,
        };
        assert_eq!(node.to_string(), "function");
        assert_eq!(node.node_type(), "function");
    }

    // Test topological_sort function
    #[test]
    fn test_topological_sort_simple_chain() {
        let mut node_map = HashMap::new();

        // Create a simple chain: A -> B -> C
        node_map.insert(
            "A".to_string(),
            ExecutableNode {
                id: "A".to_string(),
                node_data: NodeData::Stream(StreamParams::new("org1", "stream1", StreamType::Logs)),
                children: vec!["B".to_string()],
                is_disabled: false,
            },
        );

        node_map.insert(
            "B".to_string(),
            ExecutableNode {
                id: "B".to_string(),
                node_data: NodeData::Function(config::meta::pipeline::components::FunctionParams {
                    name: "func1".to_string(),
                    after_flatten: false,
                    num_args: 0,
                    raw_fn: None,
                }),
                children: vec!["C".to_string()],
                is_disabled: false,
            },
        );

        node_map.insert(
            "C".to_string(),
            ExecutableNode {
                id: "C".to_string(),
                node_data: NodeData::Stream(StreamParams::new("org1", "stream2", StreamType::Logs)),
                children: vec![],
                is_disabled: false,
            },
        );

        let result = topological_sort(&node_map);
        assert!(result.is_ok());
        let sorted = result.unwrap();
        assert_eq!(sorted.len(), 3);

        // A should come before B, B should come before C
        let a_pos = sorted.iter().position(|x| x == "A").unwrap();
        let b_pos = sorted.iter().position(|x| x == "B").unwrap();
        let c_pos = sorted.iter().position(|x| x == "C").unwrap();

        assert!(a_pos < b_pos);
        assert!(b_pos < c_pos);
    }

    #[test]
    fn test_topological_sort_single_node() {
        let mut node_map = HashMap::new();

        node_map.insert(
            "A".to_string(),
            ExecutableNode {
                id: "A".to_string(),
                node_data: NodeData::Stream(StreamParams::new("org1", "stream1", StreamType::Logs)),
                children: vec![],
                is_disabled: false,
            },
        );

        let result = topological_sort(&node_map);
        assert!(result.is_ok());
        let sorted = result.unwrap();
        assert_eq!(sorted.len(), 1);
        assert_eq!(sorted[0], "A");
    }

    #[test]
    fn test_topological_sort_empty() {
        let node_map = HashMap::new();
        let result = topological_sort(&node_map);
        assert!(result.is_ok());
        let sorted = result.unwrap();
        assert!(sorted.is_empty());
    }

    // Test resolve_stream_name function
    #[test]
    fn test_resolve_stream_name_simple_field() {
        let record = json::json!({
            "stream": "test_stream",
            "value": 42
        });

        let result = resolve_stream_name("{stream}", &record);
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), "test_stream");
    }

    #[test]
    fn test_resolve_stream_name_complex_pattern() {
        let record = json::json!({
            "app": "myapp",
            "env": "prod",
            "version": "1.0"
        });

        let result = resolve_stream_name("logs-{app}-{env}-{version}", &record);
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), "logs-myapp-prod-1.0");
    }

    #[test]
    fn test_resolve_stream_name_missing_field() {
        let record = json::json!({
            "existing": "value"
        });

        let result = resolve_stream_name("{missing_field}", &record);
        assert!(result.is_err());
        assert!(
            result
                .unwrap_err()
                .to_string()
                .contains("Field name missing_field not found")
        );
    }

    #[test]
    fn test_resolve_stream_name_no_pattern() {
        let record = json::json!({
            "field": "value"
        });

        let result = resolve_stream_name("static_stream_name", &record);
        assert!(result.is_ok());
        assert_eq!(result.unwrap(), "static_stream_name");
    }

    // Test BatchBuffer (enterprise feature)
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_batch_buffer_new() {
        let buffer = BatchBuffer::new();
        assert!(buffer.records.is_empty());
        assert_eq!(buffer.total_bytes, 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_batch_buffer_add_records() {
        let mut buffer = BatchBuffer::new();
        let records = vec![
            json::json!({"key1": "value1"}),
            json::json!({"key2": "value2"}),
        ];

        buffer.add_records(records.clone());

        assert_eq!(buffer.records.len(), 2);
        assert!(buffer.total_bytes > 0);
        assert_eq!(buffer.records[0], records[0]);
        assert_eq!(buffer.records[1], records[1]);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_batch_buffer_should_flush_by_size() {
        let mut buffer = BatchBuffer::new();

        // Add records up to the limit
        for i in 0..50 {
            buffer.add_records(vec![json::json!({"id": i})]);
        }

        assert!(buffer.should_flush()); // Should flush due to record count
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_batch_buffer_take_records() {
        let mut buffer = BatchBuffer::new();
        let records = vec![
            json::json!({"key1": "value1"}),
            json::json!({"key2": "value2"}),
        ];

        buffer.add_records(records.clone());
        let taken = buffer.take_records();

        assert_eq!(taken.len(), 2);
        assert_eq!(taken[0], records[0]);
        assert_eq!(taken[1], records[1]);

        // Buffer should be empty after taking
        assert!(buffer.records.is_empty());
        assert_eq!(buffer.total_bytes, 0);
    }

    // Tests for CompiledFunctionRuntime enum
    #[test]
    fn test_compiled_function_runtime_enum_js_variant() {
        use transform::js::JSRuntimeConfig;

        let js_config = JSRuntimeConfig {
            function: "function(row) { return row; }".to_string(),
            params: vec!["row".to_string()],
        };

        let runtime = CompiledFunctionRuntime::JS(js_config.clone(), false);

        // Test pattern matching
        match runtime {
            CompiledFunctionRuntime::JS(config, is_result_array) => {
                assert_eq!(config.params.len(), 1);
                assert_eq!(config.params[0], "row");
                assert!(!is_result_array);
            }
            _ => panic!("Expected JS variant"),
        }
    }

    #[test]
    fn test_compiled_function_runtime_enum_vrl_variant() {
        use transform::compile_vrl_function;

        // Use actual VRL compilation to get a valid program
        let vrl_code = ". = {}";
        let result = compile_vrl_function(vrl_code, "test_org");
        assert!(result.is_ok());

        let vrl_config = result.unwrap();
        let fields = vec!["field1".to_string(), "field2".to_string()];
        let vrl_resolver = VRLResultResolver {
            program: vrl_config.program,
            fields: fields.clone(),
        };

        let runtime = CompiledFunctionRuntime::VRL(Box::new(vrl_resolver), false);

        // Test pattern matching
        match runtime {
            CompiledFunctionRuntime::VRL(resolver, is_result_array) => {
                assert_eq!(resolver.fields.len(), 2);
                assert_eq!(resolver.fields, fields);
                assert!(!is_result_array);
            }
            _ => panic!("Expected VRL variant"),
        }
    }

    #[test]
    fn test_compiled_function_runtime_result_array_flags() {
        use transform::{compile_vrl_function, js::JSRuntimeConfig};

        let js_config = JSRuntimeConfig {
            function: "function(rows) { return rows; }".to_string(),
            params: vec!["rows".to_string()],
        };

        // Test JS with result array flag
        let js_runtime = CompiledFunctionRuntime::JS(js_config, true);
        match js_runtime {
            CompiledFunctionRuntime::JS(_, is_result_array) => {
                assert!(is_result_array, "JS result array flag should be true");
            }
            _ => panic!("Expected JS variant"),
        }

        // Test VRL with result array flag
        let vrl_code = ". = {}";
        let vrl_config = compile_vrl_function(vrl_code, "test_org").unwrap();
        let fields = vec!["field1".to_string()];
        let vrl_resolver = VRLResultResolver {
            program: vrl_config.program,
            fields,
        };
        let vrl_runtime = CompiledFunctionRuntime::VRL(Box::new(vrl_resolver), true);
        match vrl_runtime {
            CompiledFunctionRuntime::VRL(_, is_result_array) => {
                assert!(is_result_array, "VRL result array flag should be true");
            }
            _ => panic!("Expected VRL variant"),
        }
    }

    #[test]
    fn test_compiled_function_runtime_clone() {
        use transform::js::JSRuntimeConfig;

        let js_config = JSRuntimeConfig {
            function: "function(row) { return row; }".to_string(),
            params: vec!["row".to_string()],
        };

        let runtime = CompiledFunctionRuntime::JS(js_config, false);
        let cloned = runtime.clone();

        // Verify clone works correctly
        match cloned {
            CompiledFunctionRuntime::JS(config, _) => {
                assert_eq!(config.params.len(), 1);
                assert!(config.function.contains("function"));
            }
            _ => panic!("Expected JS variant"),
        }
    }

    // Test for JS function compilation in register_functions context
    #[test]
    fn test_js_function_detection() {
        use config::meta::function::Transform;

        // Test JS function detection
        let js_transform = Transform {
            function: "function(row) { return row; }".to_string(),
            name: "test_js".to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(1), // JS type
            streams: None,
        };
        assert!(js_transform.is_js());
        assert!(!js_transform.is_vrl());

        // Test VRL function detection
        let vrl_transform = Transform {
            function: ". = {}".to_string(),
            name: "test_vrl".to_string(),
            params: String::new(),
            num_args: 0,
            trans_type: Some(0), // VRL type
            streams: None,
        };
        assert!(vrl_transform.is_vrl());
        assert!(!vrl_transform.is_js());

        // Test default (should not be JS)
        let default_transform = Transform {
            function: ". = {}".to_string(),
            name: "test_default".to_string(),
            params: String::new(),
            num_args: 0,
            trans_type: None,
            streams: None,
        };
        assert!(!default_transform.is_js());
    }

    #[test]
    fn test_js_result_array_detection() {
        use config::meta::function::Transform;

        // Test JS function with result array marker
        let js_result_array_transform = Transform {
            function: "#ResultArray# function(rows) { return rows.map(r => r); }".to_string(),
            name: "test_result_array".to_string(),
            params: "rows".to_string(),
            num_args: 1,
            trans_type: Some(1), // JS type
            streams: None,
        };
        assert!(js_result_array_transform.is_js());
        assert!(js_result_array_transform.is_result_array_js());

        // Test JS function without result array marker
        let js_normal_transform = Transform {
            function: "function(row) { return row; }".to_string(),
            name: "test_normal".to_string(),
            params: "row".to_string(),
            num_args: 1,
            trans_type: Some(1), // JS type
            streams: None,
        };
        assert!(js_normal_transform.is_js());
        assert!(!js_normal_transform.is_result_array_js());
    }

    // Test error handling for JS functions
    #[test]
    fn test_js_compilation_error_handling() {
        use transform::js::compile_js_function;

        // Test invalid JS function
        let invalid_js = "this is not valid javascript {{{";
        let result = compile_js_function(invalid_js, "test_org");

        // Should return an error
        assert!(result.is_err());
    }

    #[test]
    fn test_js_execution_with_simple_record() {
        use transform::js::{apply_js_fn, compile_js_function};

        // Compile a simple JS function (operates directly on 'row' variable)
        let js_code = r#"
            row.processed = true;
            row.count = (row.count || 0) + 1;
        "#;

        let js_config = compile_js_function(js_code, "test_org");
        assert!(
            js_config.is_ok(),
            "JS compilation should succeed: {:?}",
            js_config.err()
        );

        let js_config = js_config.unwrap();

        // Test execution
        let input = json::json!({
            "name": "test",
            "count": 5
        });

        let (result, error) = apply_js_fn(
            &js_config,
            input.clone(),
            "test_org",
            &["test_stream".to_string()],
        );

        // Should succeed
        assert!(
            error.is_none(),
            "JS execution should not error: {:?}",
            error
        );
        assert_eq!(result["processed"], true);
        assert_eq!(result["count"], 6);
        assert_eq!(result["name"], "test");
    }

    // --- node mute / is_disabled bypass ---

    fn dummy_metadata(node_idx: usize) -> ProcessMetadata {
        ProcessMetadata {
            pipeline_id: "pipe-1".to_string(),
            node_idx,
            org_id: "org-1".to_string(),
            pipeline_name: "wf-1".to_string(),
            pipeline_kind: PipelineKind::User,
            stream_name: None,
            source_stream_name: "src".to_string(),
            source_stream_type: StreamType::Logs,
            inv_id: "test".to_string(),
            print_event: false,
            leaf_dest_stream: None,
            return_value_for_error: false,
            drop_on_abort: true,
            suppress_destinations: false,
            status_only_http_errors: false,
            cancel: None,
            flatten_records: true,
            ingest_other_types: true,
        }
    }

    /// Builds the channel plumbing a `process_node` test needs: an input sender to feed
    /// records on, one receiver per requested child (so the test can assert what got
    /// forwarded), a throwaway error channel, and - if requested - an inputs/replay
    /// channel, all bundled into a ready-to-use `ProcessChannels`.
    #[allow(clippy::type_complexity)]
    fn build_test_channels(
        num_children: usize,
        with_inputs_channel: bool,
    ) -> (
        Sender<PipelineItem>,
        Vec<Receiver<PipelineItem>>,
        Option<Receiver<(String, Value)>>,
        ProcessChannels,
    ) {
        let (input_tx, input_rx) = channel(4);
        let (error_tx, _error_rx) = channel(4);

        let (child_senders, child_receivers): (Vec<_>, Vec<_>) =
            (0..num_children).map(|_| channel(4)).unzip();

        let (inputs_sender, inputs_rx) = if with_inputs_channel {
            let (tx, rx) = channel(4);
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };

        let channels = ProcessChannels {
            receiver: input_rx,
            child_senders,
            result_sender: None,
            error_sender: error_tx,
            inputs_sender,
            outputs_sender: None,
        };

        (input_tx, child_receivers, inputs_rx, channels)
    }

    /// Sends `records` in order as `PipelineItem`s on `input_tx`.
    async fn send_records(input_tx: &Sender<PipelineItem>, records: Vec<Value>) {
        for (idx, record) in records.into_iter().enumerate() {
            input_tx
                .send(PipelineItem {
                    idx,
                    record,
                    flattened: false,
                })
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn test_process_node_disabled_forwards_input_unchanged_and_skips_send_input() {
        // A disabled Function node must not run its transform - it should just forward
        // whatever it received to its children, and must not record anything on the
        // inputs channel (which backs the Input/Output panel + retry_run's replay map).
        let node = ExecutableNode {
            id: "fn-1".to_string(),
            node_data: NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: "should-not-run".to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            children: vec!["child-1".to_string()],
            is_disabled: true,
        };

        let (input_tx, mut child_rx, inputs_rx, channels) = build_test_channels(1, true);
        let mut inputs_rx = inputs_rx.unwrap();

        let record = json::json!({"key": "value", "untouched": true});
        send_records(&input_tx, vec![record.clone()]).await;
        drop(input_tx);

        let result = process_node(dummy_metadata(1), node, None, channels, Vec::new()).await;

        assert!(result.is_ok());

        let forwarded = child_rx[0]
            .try_recv()
            .expect("disabled node should forward its input unchanged to children");
        assert_eq!(forwarded.record, record);

        assert!(
            inputs_rx.try_recv().is_err(),
            "disabled node must not populate the inputs/replay channel"
        );
    }

    #[tokio::test]
    async fn test_process_node_disabled_destination_with_no_children_drains_without_panic() {
        // "disable this destination" should fall out for free: bypassing a leaf node
        // with zero children is just draining the input with nowhere to send it.
        let node = ExecutableNode {
            id: "dest-1".to_string(),
            node_data: NodeData::Destination(
                config::meta::pipeline::components::WorkflowDestination {
                    destination_id: "dest-1".to_string(),
                    template_override: None,
                },
            ),
            children: vec![],
            is_disabled: true,
        };

        let (input_tx, _child_rx, _inputs_rx, channels) = build_test_channels(0, false);

        let records = (0..3).map(|i| json::json!({"i": i})).collect();
        send_records(&input_tx, records).await;
        drop(input_tx);

        let result = process_node(dummy_metadata(1), node, None, channels, Vec::new()).await;

        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn test_process_node_disabled_workflow_trigger_is_not_bypassed() {
        // The WorkflowTrigger node must ignore is_disabled entirely and keep running
        // its normal branch - which, unlike the generic bypass branch, does record
        // through the inputs channel. This distinguishes "ran normally" from "bypassed".
        let node = ExecutableNode {
            id: "trigger-1".to_string(),
            node_data: NodeData::WorkflowTrigger,
            children: vec!["child-1".to_string()],
            is_disabled: true,
        };

        let (input_tx, mut child_rx, inputs_rx, channels) = build_test_channels(1, true);
        let mut inputs_rx = inputs_rx.unwrap();

        let record = json::json!({"triggered": true});
        send_records(&input_tx, vec![record.clone()]).await;
        drop(input_tx);

        let result = process_node(dummy_metadata(0), node, None, channels, Vec::new()).await;

        assert!(result.is_ok());

        let forwarded = child_rx[0]
            .try_recv()
            .expect("disabled WorkflowTrigger should still forward records");
        assert_eq!(forwarded.record, record);

        let (recorded_id, recorded_value) = inputs_rx
            .try_recv()
            .expect("disabled WorkflowTrigger must still run its normal branch and record input");
        assert_eq!(recorded_id, "trigger-1");
        assert_eq!(recorded_value, record);
    }

    #[tokio::test]
    async fn test_unsupported_node_sends_single_error_with_record_count() {
        let node = ExecutableNode {
            id: "mystery-1".to_string(),
            node_data: NodeData::Unsupported,
            children: vec![],
            is_disabled: false,
        };

        let (input_tx, input_rx) = channel(8);
        let (error_tx, mut error_rx) = channel(8);
        let (inputs_tx, mut inputs_rx) = channel(8);
        let channels = ProcessChannels {
            receiver: input_rx,
            child_senders: vec![],
            result_sender: None,
            error_sender: error_tx,
            inputs_sender: Some(inputs_tx),
            outputs_sender: None,
        };

        let records: Vec<Value> = (0..3).map(|i| json::json!({"i": i})).collect();
        send_records(&input_tx, records).await;
        drop(input_tx);

        let result = process_node(dummy_metadata(1), node, None, channels, Vec::new()).await;
        assert!(result.is_ok());

        // the inputs channel is the run history, so every record must still land there
        for _ in 0..3 {
            assert!(
                inputs_rx.try_recv().is_ok(),
                "each record must be recorded as node input"
            );
        }
        assert!(inputs_rx.try_recv().is_err());

        let (node_id, _, message, ..) = error_rx.try_recv().expect("one error entry expected");
        assert_eq!(node_id, "mystery-1");
        assert!(
            message.contains('3'),
            "error must carry the record count, got: {message}"
        );
        assert!(
            error_rx.try_recv().is_err(),
            "exactly one error entry, not one per record"
        );
    }

    /// Runs a VRL function node over `records`; returns what it forwarded and the errors it sent.
    async fn run_vrl_function_node(
        source: &str,
        records: Vec<Value>,
        drop_on_abort: bool,
    ) -> (Vec<Value>, Vec<String>) {
        let program = transform::compile_vrl_function(source, "org-1")
            .unwrap()
            .program;
        let runtime = CompiledFunctionRuntime::VRL(
            Box::new(VRLResultResolver {
                program,
                fields: vec![],
            }),
            config::meta::function::RESULT_ARRAY.is_match(source),
        );
        let node = ExecutableNode {
            id: "fn-1".to_string(),
            node_data: NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: "f".to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            children: vec!["child-1".to_string()],
            is_disabled: false,
        };
        let (input_tx, input_rx) = channel(8);
        let (error_tx, mut error_rx) = channel(8);
        let (child_tx, mut child_rx) = channel(8);
        let channels = ProcessChannels {
            receiver: input_rx,
            child_senders: vec![child_tx],
            result_sender: None,
            error_sender: error_tx,
            inputs_sender: None,
            outputs_sender: None,
        };
        send_records(&input_tx, records).await;
        drop(input_tx);
        let metadata = ProcessMetadata {
            drop_on_abort,
            ..dummy_metadata(1)
        };
        process_node(metadata, node, Some(runtime), channels, Vec::new())
            .await
            .unwrap();
        let mut forwarded = vec![];
        while let Ok(item) = child_rx.try_recv() {
            forwarded.push(item.record);
        }
        let mut errors = vec![];
        while let Ok((_, _, message, ..)) = error_rx.try_recv() {
            errors.push(message);
        }
        (forwarded, errors)
    }

    #[tokio::test]
    async fn test_vrl_abort_drops_the_row_without_an_error() {
        let source = "if .drop == true { abort }\n.";
        let (forwarded, errors) = run_vrl_function_node(
            source,
            vec![json::json!({"drop": true}), json::json!({"drop": false})],
            true,
        )
        .await;
        assert_eq!(forwarded, vec![json::json!({"drop": false})]);
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[tokio::test]
    async fn test_vrl_runtime_error_forwards_the_original_row_and_reports() {
        let source = ".n = to_int!(.v)\n.";
        let record = json::json!({"v": "not a number"});
        let (forwarded, errors) = run_vrl_function_node(source, vec![record.clone()], true).await;
        assert_eq!(forwarded, vec![record]);
        assert_eq!(errors.len(), 1);
    }

    #[tokio::test]
    async fn test_vrl_result_array_abort_drops_the_batch_without_an_error() {
        let source = "#ResultArray#\nabort\n.";
        let (forwarded, errors) = run_vrl_function_node(
            source,
            vec![json::json!({"a": 1}), json::json!({"a": 2})],
            true,
        )
        .await;
        assert!(forwarded.is_empty(), "{forwarded:?}");
        assert!(errors.is_empty(), "{errors:?}");
    }

    #[tokio::test]
    async fn test_vrl_abort_in_a_workflow_forwards_and_reports() {
        let cases = ["if .drop == true { abort }\n.", "#ResultArray#\nabort\n."];
        for source in cases {
            let record = json::json!({"drop": true});
            let (forwarded, errors) =
                run_vrl_function_node(source, vec![record.clone()], false).await;
            assert_eq!(forwarded, vec![record], "{source}");
            assert_eq!(errors.len(), 1, "{source}: {errors:?}");
        }
    }

    #[tokio::test]
    async fn test_vrl_result_array_error_forwards_the_batch_and_reports() {
        let source = "#ResultArray#\nx = string!(.[0].missing)\n.";
        let records = vec![json::json!({"a": 1}), json::json!({"a": 2})];
        let (forwarded, errors) = run_vrl_function_node(source, records.clone(), true).await;
        assert_eq!(forwarded, records);
        assert_eq!(errors.len(), 1);
    }

    #[test]
    fn test_a_failed_cross_type_ingestion_is_reported_on_the_source_stream() {
        let source = StreamParams::new("org-1", "src", StreamType::Logs);
        let destination = StreamParams::new("org-1", "cpu", StreamType::Metrics);
        let cases = [
            (Some(200), None),
            (
                Some(500),
                Some("cross-type ingestion to metrics:cpu failed (status 500)"),
            ),
            (
                None,
                Some("cross-type ingestion to metrics:cpu failed: request error"),
            ),
        ];
        for (status, expected) in cases {
            let error = cross_type_ingest_error(
                ("pipe-1", "wf-1"),
                ("leaf-1", "stream"),
                source.clone(),
                &destination,
                status,
                7,
            );
            let Some(expected) = expected else {
                assert!(error.is_none(), "{status:?}");
                continue;
            };
            let error = error.expect("a failure is reported");
            assert_eq!((error._timestamp, &error.stream_params), (7, &source));
            let ErrorSource::Pipeline(report) = error.error_source else {
                panic!("not a pipeline error");
            };
            assert_eq!(
                (report.pipeline_id.as_str(), report.pipeline_name.as_str()),
                ("pipe-1", "wf-1")
            );
            let node = &report.node_errors["leaf-1"];
            let messages: Vec<&str> = node.errors.iter().map(|(m, _)| m.as_str()).collect();
            assert_eq!(messages, vec![expected]);
        }
    }

    #[tokio::test]
    async fn test_a_scheduled_run_returns_another_types_rows_to_its_caller() {
        let table = StreamParams::new("org-1", "lookup", StreamType::EnrichmentTables);
        let source = NodeData::Query(config::meta::pipeline::components::DerivedStream {
            org_id: "org-1".to_string(),
            stream_type: StreamType::Logs,
            ..Default::default()
        });
        let node_map = HashMap::from([
            (
                "query".to_string(),
                ExecutableNode {
                    id: "query".to_string(),
                    node_data: source,
                    children: vec!["table".to_string()],
                    is_disabled: false,
                },
            ),
            (
                "table".to_string(),
                ExecutableNode {
                    id: "table".to_string(),
                    node_data: NodeData::Stream(table.clone()),
                    children: Vec::new(),
                    is_disabled: false,
                },
            ),
        ]);
        let pipeline = ExecutablePipeline {
            id: "pipe-1".to_string(),
            version: 0,
            name: "to-table".to_string(),
            is_realtime: false,
            source_node_id: "query".to_string(),
            sorted_nodes: vec!["query".to_string(), "table".to_string()],
            function_map: HashMap::new(),
            node_map,
            handle_children: HashMap::new(),
            kind: PipelineKind::User,
        };
        let records = vec![
            json::json!({"_timestamp": 1, "user": "a"}),
            json::json!({"_timestamp": 2, "user": "b"}),
        ];

        let results = pipeline
            .process_batch("org-1", records.clone(), None)
            .await
            .unwrap();

        // The scheduler writes these with the node's meta, so `append_data` is honoured.
        let rows: Vec<Value> = results
            .get(&table)
            .map(|rows| rows.iter().map(|(_, row)| row.clone()).collect())
            .unwrap_or_default();
        assert_eq!(rows, records);
    }

    // --- new_from_workflow trigger-node selection ---

    fn test_workflow(nodes: Vec<Node>, edges: Vec<Edge>) -> Workflow {
        Workflow {
            id: "wf-1".to_string(),
            org_id: "org-1".to_string(),
            folder_id: "folder-1".to_string(),
            created_at: 0,
            updated_at: 0,
            created_by: "tester".to_string(),
            enabled: true,
            name: "test-workflow".to_string(),
            description: String::new(),
            nodes,
            edges,
        }
    }

    #[tokio::test]
    async fn test_new_from_workflow_selects_trigger_node_over_orphan_node() {
        // Simulates a partial/draft graph: an orphan node dropped on canvas with no
        // edges yet, alongside the real trigger. Source selection must find the
        // WorkflowTrigger explicitly rather than falling back to whichever node the
        // (effectively random) HashMap iteration puts first. Uses a Destination (not
        // Function) node for the orphan so building the executable doesn't require a
        // real function/DB lookup via register_functions().
        let orphan = Node::new(
            "orphan-1".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: "unwired-dest".to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "default".to_string(),
        );
        let trigger = Node::new(
            "trigger-1".to_string(),
            NodeData::WorkflowTrigger,
            0.0,
            0.0,
            "input".to_string(),
        );
        let dest = Node::new(
            "dest-1".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: "dest-1".to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "output".to_string(),
        );
        let workflow = test_workflow(
            vec![orphan, trigger, dest],
            vec![Edge::new("trigger-1".to_string(), "dest-1".to_string())],
        );

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("should build executable pipeline from a partial workflow graph");

        assert_eq!(executable.source_node_id, "trigger-1");
    }

    #[tokio::test]
    async fn test_new_from_workflow_without_trigger_silently_picks_a_node() {
        // Documents current behavior: when no WorkflowTrigger node is present,
        // `new_from_workflow` falls back to `sorted_nodes[0]` instead of returning a
        // "no trigger node in graph" error. This is reachable now that draft=true
        // allows testing/saving a graph before its trigger node is placed.
        let dest_node = Node::new(
            "dest-1".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: "dest-1".to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "default".to_string(),
        );
        let workflow = test_workflow(vec![dest_node], vec![]);

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("currently succeeds instead of erroring on a trigger-less graph");

        assert_eq!(executable.source_node_id, "dest-1");
    }

    // --- pipeline entry node, on stored rows that never went through validate() ---

    fn legacy_stream_node(id: &str, stream_name: &str) -> Node {
        Node::new(
            id.to_string(),
            NodeData::Stream(StreamParams::new("org-1", stream_name, StreamType::Logs)),
            0.0,
            0.0,
            "default".to_string(),
        )
    }

    fn legacy_condition_node(id: &str) -> Node {
        Node::new(
            id.to_string(),
            NodeData::Condition(pass_all_condition()),
            0.0,
            0.0,
            "default".to_string(),
        )
    }

    fn legacy_pipeline(nodes: Vec<Node>, edges: &[(&str, &str)]) -> Pipeline {
        Pipeline {
            id: "legacy-pl".to_string(),
            version: 1,
            enabled: true,
            org: "org-1".to_string(),
            name: "legacy".to_string(),
            description: String::new(),
            source: PipelineSource::Realtime(StreamParams::new("org-1", "src", StreamType::Logs)),
            kind: PipelineKind::User,
            nodes,
            edges: edges
                .iter()
                .map(|(source, target)| Edge::new(source.to_string(), target.to_string()))
                .collect(),
        }
    }

    #[tokio::test]
    async fn test_compile_enters_a_legacy_pipeline_at_its_first_node() {
        let shapes = [
            // two roots: the source S and the unconnected U
            legacy_pipeline(
                vec![
                    legacy_stream_node("S", "src"),
                    legacy_stream_node("D", "dst"),
                    legacy_stream_node("U", "orphan"),
                ],
                &[("S", "D")],
            ),
            // the condition X feeding S is the only root
            legacy_pipeline(
                vec![
                    legacy_stream_node("S", "src"),
                    legacy_stream_node("D", "dst"),
                    legacy_condition_node("X"),
                ],
                &[("S", "D"), ("X", "S")],
            ),
        ];
        for pipeline in shapes {
            for _ in 0..32 {
                let executable = ExecutablePipeline::new_unreported(&pipeline).await.unwrap();
                assert_eq!(executable.source_node_id, "S", "{:?}", pipeline.edges);
            }
        }
    }

    #[tokio::test]
    async fn test_compile_refuses_a_pipeline_whose_first_node_is_not_a_source() {
        let query = Node::new(
            "Q".to_string(),
            NodeData::Query(config::meta::pipeline::components::DerivedStream {
                org_id: "org-1".to_string(),
                stream_type: StreamType::Logs,
                ..Default::default()
            }),
            0.0,
            0.0,
            "input".to_string(),
        );
        let cases = [
            (legacy_pipeline(vec![], &[]), false),
            (
                legacy_pipeline(
                    vec![legacy_condition_node("X"), legacy_stream_node("D", "dst")],
                    &[("X", "D")],
                ),
                false,
            ),
            (
                legacy_pipeline(vec![query, legacy_stream_node("D", "dst")], &[("Q", "D")]),
                true,
            ),
        ];
        for (pipeline, compiles) in cases {
            match ExecutablePipeline::compile(&pipeline).await {
                Ok(executable) => {
                    assert!(compiles, "{:?} compiled", pipeline.nodes);
                    assert_eq!(executable.source_node_id, pipeline.nodes[0].id);
                }
                Err((report, e)) => {
                    let error = e.to_string();
                    assert!(!compiles, "{:?}: {error}", pipeline.nodes);
                    assert!(error.starts_with("Init error"), "{error}");
                    assert_eq!(report.as_deref(), Some(error.as_str()));
                }
            }
        }
    }

    #[tokio::test]
    async fn test_a_legacy_pipeline_writes_only_along_its_sources_path() {
        // X feeds S and Y, so X is the only root and neither X nor Y is reachable from S
        let pipeline = legacy_pipeline(
            vec![
                legacy_stream_node("S", "src"),
                legacy_stream_node("D", "dst"),
                legacy_stream_node("X", "upstream"),
                legacy_stream_node("Y", "orphan"),
            ],
            &[("S", "D"), ("X", "S"), ("X", "Y")],
        );
        let executable = ExecutablePipeline::new_unreported(&pipeline).await.unwrap();
        let records = vec![json::json!({"n": 1}), json::json!({"n": 2})];

        let results = executable
            .process_batch("org-1", records.clone(), Some("src".to_string()))
            .await
            .unwrap();

        let written: Vec<(&StreamParams, Vec<Value>)> = results
            .iter()
            .map(|(stream, rows)| (stream, rows.iter().map(|(_, row)| row.clone()).collect()))
            .collect();
        let dst = StreamParams::new("org-1", "dst", StreamType::Logs);
        assert_eq!(written, vec![(&dst, records)]);
    }

    fn branch_metadata() -> ProcessMetadata {
        ProcessMetadata {
            pipeline_id: "pipeline-1".to_string(),
            node_idx: 1,
            org_id: "org-1".to_string(),
            pipeline_name: "branch-workflow".to_string(),
            pipeline_kind: PipelineKind::User,
            stream_name: Some("logs".to_string()),
            source_stream_name: "logs".to_string(),
            source_stream_type: StreamType::Logs,
            inv_id: "test".to_string(),
            print_event: false,
            leaf_dest_stream: None,
            return_value_for_error: false,
            drop_on_abort: false,
            suppress_destinations: false,
            status_only_http_errors: false,
            cancel: None,
            flatten_records: false,
            ingest_other_types: true,
        }
    }

    fn eq_case(
        handle: &str,
        column: &str,
        value: &str,
    ) -> config::meta::pipeline::components::BranchCase {
        config::meta::pipeline::components::BranchCase {
            handle: handle.to_string(),
            label: None,
            conditions: Some(config::meta::pipeline::components::ConditionParams::V1 {
                conditions: config::meta::alerts::ConditionList::EndCondition(
                    config::meta::alerts::Condition {
                        column: column.to_string(),
                        operator: config::meta::alerts::Operator::EqualTo,
                        value: json::json!(value),
                        ignore_case: false,
                        case_insensitive: None,
                    },
                ),
            }),
        }
    }

    fn pass_all_condition() -> config::meta::pipeline::components::ConditionParams {
        config::meta::pipeline::components::ConditionParams::V1 {
            conditions: config::meta::alerts::ConditionList::EndCondition(
                config::meta::alerts::Condition {
                    column: "severity".to_string(),
                    operator: config::meta::alerts::Operator::EqualTo,
                    value: json::json!("high"),
                    ignore_case: false,
                    case_insensitive: None,
                },
            ),
        }
    }

    fn branch_exec_node(
        id: &str,
        params: config::meta::pipeline::components::BranchParams,
        children: Vec<String>,
    ) -> ExecutableNode {
        ExecutableNode {
            id: id.to_string(),
            node_data: NodeData::Branch(params),
            children,
            is_disabled: false,
        }
    }

    #[tokio::test]
    async fn test_branch_first_match_wins_when_record_matches_two_cases() {
        let params = config::meta::pipeline::components::BranchParams {
            cases: vec![
                eq_case("case_0", "severity", "high"),
                eq_case("case_1", "team", "nobody"),
                eq_case("case_2", "region", "us"),
            ],
            else_handle: None,
        };
        let node = branch_exec_node(
            "b1",
            params.clone(),
            vec!["c0".to_string(), "c1".to_string(), "c2".to_string()],
        );

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(1);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(1);
        let (c1_tx, mut c1_rx) = tokio::sync::mpsc::channel(1);
        let (c2_tx, mut c2_rx) = tokio::sync::mpsc::channel(1);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        // matches case_0 and case_2; exclusivity means only case_0's child may receive it
        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({"severity": "high", "region": "us"}),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let handle_routes = vec![
            ("case_0".to_string(), vec![c0_tx]),
            ("case_1".to_string(), vec![c1_tx]),
            ("case_2".to_string(), vec![c2_tx]),
        ];

        let mut busy = Duration::ZERO;
        let outcome = process_branch_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            handle_routes,
            &mut busy,
        )
        .await;

        assert_eq!(outcome.routed, 1);
        assert_eq!(outcome.dropped, 0);
        assert!(
            c0_rx.try_recv().is_ok(),
            "first matching case must receive the record"
        );
        assert!(c1_rx.try_recv().is_err());
        assert!(
            c2_rx.try_recv().is_err(),
            "later matching case must not also receive it"
        );
    }

    #[tokio::test]
    async fn test_branch_rule_less_arm_matches_nothing_and_does_not_starve_later_arms() {
        let params = config::meta::pipeline::components::BranchParams {
            cases: vec![
                config::meta::pipeline::components::BranchCase {
                    handle: "case_0".to_string(),
                    label: None,
                    conditions: None,
                },
                eq_case("case_1", "severity", "high"),
            ],
            else_handle: None,
        };
        let node = branch_exec_node(
            "b1",
            params.clone(),
            vec!["c0".to_string(), "c1".to_string()],
        );

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(1);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(1);
        let (c1_tx, mut c1_rx) = tokio::sync::mpsc::channel(1);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({"severity": "high"}),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let handle_routes = vec![
            ("case_0".to_string(), vec![c0_tx]),
            ("case_1".to_string(), vec![c1_tx]),
        ];

        let mut busy = Duration::ZERO;
        let outcome = process_branch_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            handle_routes,
            &mut busy,
        )
        .await;

        assert_eq!(outcome.routed, 1);
        assert!(
            c0_rx.try_recv().is_err(),
            "a rule-less draft arm must not swallow records"
        );
        assert!(
            c1_rx.try_recv().is_ok(),
            "the configured arm below must still receive the record"
        );
    }

    #[tokio::test]
    async fn test_branch_unmatched_record_goes_to_else_handle() {
        let params = config::meta::pipeline::components::BranchParams {
            cases: vec![eq_case("case_0", "severity", "high")],
            else_handle: Some("else".to_string()),
        };
        let node = branch_exec_node(
            "b1",
            params.clone(),
            vec!["c0".to_string(), "ce".to_string()],
        );

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(1);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(1);
        let (ce_tx, mut ce_rx) = tokio::sync::mpsc::channel(1);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({"severity": "low"}),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let handle_routes = vec![
            ("case_0".to_string(), vec![c0_tx]),
            ("else".to_string(), vec![ce_tx]),
        ];

        let mut busy = Duration::ZERO;
        let outcome = process_branch_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            handle_routes,
            &mut busy,
        )
        .await;

        assert_eq!(outcome.routed, 1);
        assert_eq!(outcome.dropped, 0);
        assert!(c0_rx.try_recv().is_err());
        assert!(
            ce_rx.try_recv().is_ok(),
            "unmatched record must leave via the else handle"
        );
    }

    #[tokio::test]
    async fn test_branch_unmatched_record_without_else_is_dropped_and_counted() {
        let params = config::meta::pipeline::components::BranchParams {
            cases: vec![eq_case("case_0", "severity", "high")],
            else_handle: None,
        };
        let node = branch_exec_node("b1", params.clone(), vec!["c0".to_string()]);

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(1);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(1);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({"severity": "low"}),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let handle_routes = vec![("case_0".to_string(), vec![c0_tx])];

        let mut busy = Duration::ZERO;
        let outcome = process_branch_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            handle_routes,
            &mut busy,
        )
        .await;

        assert!(
            c0_rx.try_recv().is_err(),
            "record matching no case must not be routed"
        );
        // A routed count of 0 alone cannot be told apart from "no records arrived", so
        // the drop is only observable if it is counted separately.
        assert_eq!(outcome.routed, 0);
        assert_eq!(outcome.dropped, 1);
    }

    #[tokio::test]
    async fn test_branch_routes_each_matching_record_to_its_own_handle() {
        let params = config::meta::pipeline::components::BranchParams {
            cases: vec![
                eq_case("case_0", "severity", "high"),
                eq_case("case_1", "severity", "low"),
            ],
            else_handle: None,
        };
        let node = branch_exec_node(
            "b1",
            params.clone(),
            vec!["c0".to_string(), "c1".to_string()],
        );

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(4);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(4);
        let (c1_tx, mut c1_rx) = tokio::sync::mpsc::channel(4);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        for (idx, severity) in ["high", "low", "high"].iter().enumerate() {
            input_tx
                .send(PipelineItem {
                    idx,
                    record: json::json!({"severity": severity}),
                    flattened: true,
                })
                .await
                .unwrap();
        }
        drop(input_tx);

        let handle_routes = vec![
            ("case_0".to_string(), vec![c0_tx]),
            ("case_1".to_string(), vec![c1_tx]),
        ];

        let mut busy = Duration::ZERO;
        let outcome = process_branch_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            handle_routes,
            &mut busy,
        )
        .await;

        assert_eq!(outcome.routed, 3);
        assert_eq!(outcome.dropped, 0);
        let mut c0 = 0;
        while c0_rx.try_recv().is_ok() {
            c0 += 1;
        }
        let mut c1 = 0;
        while c1_rx.try_recv().is_ok() {
            c1 += 1;
        }
        assert_eq!(c0, 2);
        assert_eq!(c1, 1);
    }

    #[tokio::test]
    async fn test_condition_node_still_fans_out_to_all_children_on_pass() {
        let params = config::meta::pipeline::components::ConditionParams::V1 {
            conditions: config::meta::alerts::ConditionList::EndCondition(
                config::meta::alerts::Condition {
                    column: "severity".to_string(),
                    operator: config::meta::alerts::Operator::EqualTo,
                    value: json::json!("high"),
                    ignore_case: false,
                    case_insensitive: None,
                },
            ),
        };
        let node = ExecutableNode {
            id: "cond-1".to_string(),
            node_data: NodeData::Condition(params.clone()),
            children: vec!["c0".to_string(), "c1".to_string()],
            is_disabled: false,
        };

        let (input_tx, input_rx) = tokio::sync::mpsc::channel(2);
        let (c0_tx, mut c0_rx) = tokio::sync::mpsc::channel(2);
        let (c1_tx, mut c1_rx) = tokio::sync::mpsc::channel(2);
        let (error_tx, _error_rx) = tokio::sync::mpsc::channel(1);

        input_tx
            .send(PipelineItem {
                idx: 0,
                record: json::json!({"severity": "high"}),
                flattened: true,
            })
            .await
            .unwrap();
        input_tx
            .send(PipelineItem {
                idx: 1,
                record: json::json!({"severity": "low"}),
                flattened: true,
            })
            .await
            .unwrap();
        drop(input_tx);

        let mut busy = Duration::ZERO;
        let count = process_condition_node(
            &params,
            branch_metadata(),
            &node,
            ProcessChannels {
                receiver: input_rx,
                child_senders: vec![c0_tx, c1_tx],
                result_sender: None,
                error_sender: error_tx,
                inputs_sender: None,
                outputs_sender: None,
            },
            &mut busy,
        )
        .await;

        // adding Branch must not turn Condition into an exclusive router
        assert_eq!(count, 1);
        assert!(c0_rx.try_recv().is_ok());
        assert!(c1_rx.try_recv().is_ok());
        assert!(c0_rx.try_recv().is_err());
        assert!(c1_rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn test_workflow_without_handles_keeps_full_fan_out_children() {
        let trigger = Node::new(
            "t1".to_string(),
            NodeData::WorkflowTrigger,
            0.0,
            0.0,
            "input".to_string(),
        );
        let dest_a = Node::new(
            "d1".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: "dest-a".to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "output".to_string(),
        );
        let dest_b = Node::new(
            "d2".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: "dest-b".to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "output".to_string(),
        );
        let workflow = test_workflow(
            vec![trigger, dest_a, dest_b],
            vec![
                Edge::new("t1".to_string(), "d1".to_string()),
                Edge::new("t1".to_string(), "d2".to_string()),
            ],
        );

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("handle-less graph must still build");

        let trigger_node = executable.node_map.get("t1").unwrap();
        assert_eq!(trigger_node.children.len(), 2);
        // leaf detection must survive the parallel handle structure
        assert!(executable.node_map.get("d1").unwrap().children.is_empty());
        assert!(executable.node_map.get("d2").unwrap().children.is_empty());

        // Same graph with ONE handled edge added: the handle-less children must be
        // unaffected BY the presence of handle-aware wiring, which is the actual
        // zero-impact guarantee. Without this the assertions above never reach the new path.
        let mixed = test_workflow(
            vec![
                Node::new(
                    "t1".to_string(),
                    NodeData::WorkflowTrigger,
                    0.0,
                    0.0,
                    "input".to_string(),
                ),
                Node::new(
                    "d1".to_string(),
                    NodeData::Destination(
                        config::meta::pipeline::components::WorkflowDestination {
                            destination_id: "dest-a".to_string(),
                            template_override: None,
                        },
                    ),
                    0.0,
                    0.0,
                    "output".to_string(),
                ),
            ],
            vec![Edge::new_with_handle(
                "t1".to_string(),
                "d1".to_string(),
                "true".to_string(),
            )],
        );
        let executable = ExecutablePipeline::new_from_workflow(&mixed)
            .await
            .expect("graph with a handled edge must still build");
        assert_eq!(executable.node_map.get("t1").unwrap().children.len(), 1);
        assert!(executable.node_map.get("d1").unwrap().children.is_empty());
    }

    #[tokio::test]
    async fn test_workflow_branch_routes_record_to_the_matching_handles_child() {
        let branch_params = config::meta::pipeline::components::BranchParams {
            cases: vec![
                eq_case("case_0", "severity", "high"),
                eq_case("case_1", "severity", "low"),
            ],
            else_handle: None,
        };
        let workflow = test_workflow(
            vec![
                Node::new(
                    "t1".to_string(),
                    NodeData::WorkflowTrigger,
                    0.0,
                    0.0,
                    "input".to_string(),
                ),
                Node::new(
                    "b1".to_string(),
                    NodeData::Branch(branch_params),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
                Node::new(
                    "high_arm".to_string(),
                    NodeData::Condition(pass_all_condition()),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
                Node::new(
                    "low_arm".to_string(),
                    NodeData::Condition(pass_all_condition()),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
            ],
            vec![
                Edge::new("t1".to_string(), "b1".to_string()),
                Edge::new_with_handle(
                    "b1".to_string(),
                    "high_arm".to_string(),
                    "case_0".to_string(),
                ),
                Edge::new_with_handle(
                    "b1".to_string(),
                    "low_arm".to_string(),
                    "case_1".to_string(),
                ),
            ],
        );

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("branch workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                Default::default(),
            )
            .await
            .expect("workflow run must not fail");

        assert!(
            result.inputs.contains_key("high_arm"),
            "case_0's child must receive the record, got inputs for {:?}",
            result.inputs.keys().collect::<Vec<_>>()
        );
        assert!(
            !result.inputs.contains_key("low_arm"),
            "the non-matching handle's child must receive nothing"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_suppressed_destination_reports_routing_without_dispatching() {
        seed_pipeline_destination("org-1", "pagerduty");
        let workflow = destination_workflow("pagerduty");

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions {
                    suppress_destinations: true,
                    ..Default::default()
                },
            )
            .await
            .expect("suppressed run must not fail");

        assert!(
            result.errors.is_empty(),
            "a suppressed destination must not surface an error, got {:?}",
            result.errors.keys().collect::<Vec<_>>()
        );
        let output = result
            .outputs
            .get("d1")
            .expect("suppressed destination must still report an output");
        assert_eq!(
            output.first().and_then(|v| v.get("suppressed")),
            Some(&json::json!(true)),
            "suppressed destination output must be marked suppressed, got {output:?}"
        );
        assert_eq!(
            output.first().and_then(|v| v.get("destination_id")),
            Some(&json::json!("pagerduty")),
            "suppressed destination must report WHICH destination it would have used"
        );
    }

    #[cfg(feature = "enterprise")]
    fn seed_pipeline_destination(org_id: &str, name: &str) {
        seed_pipeline_destination_with_url(org_id, name, "http://127.0.0.1:1/never-dispatched");
    }

    #[cfg(feature = "enterprise")]
    fn seed_pipeline_destination_with_url(org_id: &str, name: &str, url: &str) {
        use config::meta::destinations::{Destination, Endpoint, Module};
        common::infra::config::DESTINATIONS.insert(
            format!("{org_id}/{name}"),
            Destination {
                id: None,
                org_id: org_id.to_string(),
                name: name.to_string(),
                module: Module::Pipeline {
                    endpoint: Endpoint {
                        url: url.to_string(),
                        ..Default::default()
                    },
                },
            },
        );
    }

    #[cfg(feature = "enterprise")]
    fn destination_workflow(destination_id: &str) -> Workflow {
        let trigger = Node::new(
            "t1".to_string(),
            NodeData::WorkflowTrigger,
            0.0,
            0.0,
            "input".to_string(),
        );
        let dest = Node::new(
            "d1".to_string(),
            NodeData::Destination(config::meta::pipeline::components::WorkflowDestination {
                destination_id: destination_id.to_string(),
                template_override: None,
            }),
            0.0,
            0.0,
            "output".to_string(),
        );
        test_workflow(
            vec![trigger, dest],
            vec![Edge::new("t1".to_string(), "d1".to_string())],
        )
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_suppressed_run_with_unknown_destination_reports_node_error() {
        let workflow = destination_workflow("THIS_DOES_NOT_EXIST");
        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions {
                    suppress_destinations: true,
                    ..Default::default()
                },
            )
            .await
            .expect("run must complete");

        let node_error = result
            .errors
            .get("d1")
            .expect("an unresolvable destination must surface as a node error");
        let messages: Vec<String> = node_error.errors.iter().map(|(m, _)| m.clone()).collect();
        assert!(
            messages.iter().any(|m| m.contains("THIS_DOES_NOT_EXIST")),
            "the error must name the destination, got {messages:?}"
        );
        assert!(
            !result.outputs.contains_key("d1"),
            "an unresolvable destination must not report a green suppressed output"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_empty_destination_id_is_a_draft_no_op_not_an_error() {
        let workflow = destination_workflow("");
        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions {
                    suppress_destinations: true,
                    ..Default::default()
                },
            )
            .await
            .expect("run must complete");

        // draft nodes legitimately have no destination yet; an error here is a false signal
        assert!(
            !result.errors.contains_key("d1"),
            "an unset destination is an intentional draft state, not an error, got {:?}",
            result.errors.get("d1")
        );
        assert!(
            result.inputs.get("d1").is_some_and(|v| !v.is_empty()),
            "records reaching the node must still be recorded as inputs"
        );
        assert!(
            !result.outputs.contains_key("d1"),
            "an unset destination must not report a dispatch output"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_unsuppressed_run_with_unknown_destination_reports_node_error() {
        let workflow = destination_workflow("ALSO_MISSING");
        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions {
                    suppress_destinations: false,
                    ..Default::default()
                },
            )
            .await
            .expect("run must complete");

        let node_error = result
            .errors
            .get("d1")
            .expect("an unresolvable destination must error even when not suppressed");
        let messages: Vec<String> = node_error.errors.iter().map(|(m, _)| m.clone()).collect();
        assert!(
            messages.iter().any(|m| m.contains("ALSO_MISSING")),
            "the error must name the destination, got {messages:?}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_unsuppressed_destination_to_private_address_is_blocked() {
        seed_pipeline_destination_with_url("org-1", "ssrf-metalink", "http://169.254.169.254/");
        let workflow = destination_workflow("ssrf-metalink");
        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions {
                    suppress_destinations: false,
                    ..Default::default()
                },
            )
            .await
            .expect("run must complete");

        let node_error = result
            .errors
            .get("d1")
            .expect("a private destination must surface as a node error");
        let messages: Vec<String> = node_error.errors.iter().map(|(m, _)| m.clone()).collect();
        assert!(
            messages.iter().any(|m| m.contains("SSRF")),
            "the error must come from the SSRF guard, got {messages:?}"
        );
        assert!(
            !result.outputs.contains_key("d1"),
            "a blocked destination must not report an output"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_destination_the_allowlist_admits_is_sent() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::test_a_destination_the_allowlist_admits_is_sent"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let base = crate::ssrf_test_support::secret_server().await;
                seed_pipeline_destination_with_url("org-1", "allowlisted", &format!("{base}/ok"));
                let workflow = destination_workflow("allowlisted");
                let executable = ExecutablePipeline::new_from_workflow(&workflow)
                    .await
                    .expect("workflow must build");

                let result = executable
                    .process_workflow(
                        "org-1",
                        vec![json::json!({"severity": "high"})],
                        None,
                        WorkflowRunOptions {
                            suppress_destinations: false,
                            ..Default::default()
                        },
                    )
                    .await
                    .expect("run must complete");

                let messages: Vec<String> = result
                    .errors
                    .get("d1")
                    .map(|e| e.errors.iter().map(|(m, _)| m.clone()).collect())
                    .unwrap_or_default();
                assert!(
                    messages.is_empty(),
                    "an allowlisted destination must be sent, got {messages:?}"
                );
            },
        );
    }

    fn eq_case_num(
        handle: &str,
        column: &str,
        value: i64,
    ) -> config::meta::pipeline::components::BranchCase {
        config::meta::pipeline::components::BranchCase {
            handle: handle.to_string(),
            label: None,
            conditions: Some(config::meta::pipeline::components::ConditionParams::V1 {
                conditions: config::meta::alerts::ConditionList::EndCondition(
                    config::meta::alerts::Condition {
                        column: column.to_string(),
                        operator: config::meta::alerts::Operator::EqualTo,
                        value: json::json!(value),
                        ignore_case: false,
                        case_insensitive: None,
                    },
                ),
            }),
        }
    }

    fn nested_alert_payload() -> Value {
        json::json!({
            "meta": {"alert_count": 50, "alert_name": "verify"},
            "data": []
        })
    }

    // A workflow's event shape (`meta`, `data[]`) is the contract the user writes
    // conditions and functions against, so a Condition node must pass it through intact.
    #[tokio::test]
    async fn test_workflow_condition_does_not_flatten_the_record() {
        let condition = config::meta::pipeline::components::ConditionParams::V1 {
            conditions: config::meta::alerts::ConditionList::EndCondition(
                config::meta::alerts::Condition {
                    column: "meta_alert_count".to_string(),
                    operator: config::meta::alerts::Operator::EqualTo,
                    value: json::json!(50),
                    ignore_case: false,
                    case_insensitive: None,
                },
            ),
        };
        let workflow = test_workflow(
            vec![
                Node::new(
                    "t1".to_string(),
                    NodeData::WorkflowTrigger,
                    0.0,
                    0.0,
                    "input".to_string(),
                ),
                Node::new(
                    "c1".to_string(),
                    NodeData::Condition(condition),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
            ],
            vec![Edge::new("t1".to_string(), "c1".to_string())],
        );

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("condition workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![nested_alert_payload()],
                None,
                Default::default(),
            )
            .await
            .expect("workflow run must not fail");

        let output = result
            .outputs
            .get("c1")
            .and_then(|o| o.first())
            .expect("a condition matching on the flat key must still pass the record");
        assert_eq!(
            output,
            &nested_alert_payload(),
            "the condition node must forward the record unflattened"
        );
    }

    // The same guarantee for Branch, whose routing also evaluates conditions.
    #[tokio::test]
    async fn test_workflow_branch_does_not_flatten_the_record() {
        let branch_params = config::meta::pipeline::components::BranchParams {
            cases: vec![eq_case_num("case_0", "meta_alert_count", 50)],
            else_handle: None,
        };
        let workflow = test_workflow(
            vec![
                Node::new(
                    "t1".to_string(),
                    NodeData::WorkflowTrigger,
                    0.0,
                    0.0,
                    "input".to_string(),
                ),
                Node::new(
                    "b1".to_string(),
                    NodeData::Branch(branch_params),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
                Node::new(
                    "arm".to_string(),
                    NodeData::Condition(config::meta::pipeline::components::ConditionParams::V1 {
                        conditions: config::meta::alerts::ConditionList::EndCondition(
                            config::meta::alerts::Condition {
                                column: "meta.alert_name".to_string(),
                                operator: config::meta::alerts::Operator::EqualTo,
                                value: json::json!("verify"),
                                ignore_case: false,
                                case_insensitive: None,
                            },
                        ),
                    }),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
            ],
            vec![
                Edge::new("t1".to_string(), "b1".to_string()),
                Edge::new_with_handle("b1".to_string(), "arm".to_string(), "case_0".to_string()),
            ],
        );

        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("branch workflow must build");

        let result = executable
            .process_workflow(
                "org-1",
                vec![nested_alert_payload()],
                None,
                Default::default(),
            )
            .await
            .expect("workflow run must not fail");

        let arm_input = result
            .inputs
            .get("arm")
            .and_then(|i| i.first())
            .expect("the matching handle's child must receive the record");
        assert_eq!(
            arm_input,
            &nested_alert_payload(),
            "the branch node must route the record unflattened"
        );
        // A dotted-path condition downstream must also still match the nested record.
        assert!(
            result.outputs.contains_key("arm"),
            "the downstream condition must match against the nested shape"
        );
    }

    #[tokio::test]
    async fn workflow_rejects_a_function_that_is_not_javascript() {
        // execute_workflow and retry_run skip validate_workflow, so this path must refuse both.
        let org = "org-1";
        for (name, trans_type) in [("null_typed_fn", None), ("vrl_typed_fn", Some(0))] {
            QUERY_FUNCTIONS.insert(
                format!("{org}/{name}"),
                config::meta::function::Transform {
                    function: ".a = 1 \n .".to_string(),
                    name: name.to_string(),
                    params: "row".to_string(),
                    num_args: 1,
                    trans_type,
                    streams: None,
                },
            );

            let node = Node::new(
                "fn-1".to_string(),
                NodeData::Function(config::meta::pipeline::components::FunctionParams {
                    name: name.to_string(),
                    after_flatten: false,
                    num_args: 1,
                    raw_fn: None,
                }),
                0.0,
                0.0,
                "default".to_string(),
            );
            let workflow = test_workflow(vec![node], vec![]);

            let result = workflow.register_functions().await;
            QUERY_FUNCTIONS.remove(&format!("{org}/{name}"));

            let err = result
                .expect_err("a non-JS function must be rejected by name")
                .to_string();
            assert!(
                err.contains(name) && err.contains("JavaScript"),
                "error should name the function and the reason, got: {err}"
            );
        }
    }

    #[tokio::test]
    async fn test_destination_http_client_refuses_loopback() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut sock, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let _ = sock
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret")
                    .await;
            }
        });
        let endpoint = config::meta::destinations::Endpoint {
            url: format!("http://127.0.0.1:{port}/"),
            ..Default::default()
        };
        let timeout = std::time::Duration::from_secs(5);
        let error = match destination_http_client(&endpoint, timeout) {
            Err(e) => e,
            Ok((client, _)) => match client.post(&endpoint.url).send().await {
                Ok(res) => panic!("reached {}: {}", endpoint.url, res.status()),
                Err(e) => e.to_string(),
            },
        };
        assert!(error.contains("not allowed"), "{error}");
    }

    #[test]
    fn test_destination_request_uses_endpoint_method() {
        use config::meta::destinations::{Endpoint, HTTPType};
        let client = reqwest::Client::new();
        let cases = [
            (HTTPType::POST, reqwest::Method::POST),
            (HTTPType::PUT, reqwest::Method::PUT),
            (HTTPType::GET, reqwest::Method::GET),
        ];
        for (method, expected) in cases {
            let endpoint = Endpoint {
                url: "http://example.com/ingest".to_string(),
                method,
                ..Default::default()
            };
            let req = destination_request(&client, &endpoint.method, &endpoint.url)
                .build()
                .unwrap();
            assert_eq!(req.method(), expected);
            assert_eq!(req.url().as_str(), "http://example.com/ingest");
        }
        let endpoint = Endpoint {
            url: "http://example.com/ingest".to_string(),
            ..Default::default()
        };
        let default_req = destination_request(&client, &endpoint.method, &endpoint.url)
            .build()
            .unwrap();
        assert_eq!(default_req.method(), reqwest::Method::POST);
    }

    async fn capped_body_from(base: &str) -> String {
        let endpoint = config::meta::destinations::Endpoint {
            url: format!("{base}/ok"),
            ..Default::default()
        };
        let (client, _) =
            destination_http_client(&endpoint, std::time::Duration::from_secs(5)).unwrap();
        let res = client.post(&endpoint.url).send().await.unwrap();
        assert!(res.status().is_success());
        read_body_capped(res, 4096, None).await
    }

    #[test]
    fn test_read_body_capped_hides_a_peer_only_the_allowlist_admits() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::test_read_body_capped_hides_a_peer_only_the_allowlist_admits"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let base = crate::ssrf_test_support::secret_server().await;
                assert_eq!(capped_body_from(&base).await, "");
            },
        );
    }

    #[test]
    fn test_a_pipeline_batch_goes_to_its_rendered_url_without_redirects() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::test_a_pipeline_batch_goes_to_its_rendered_url_without_redirects"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                use std::sync::{Arc, Mutex};

                use tokio::io::{AsyncReadExt, AsyncWriteExt};

                use crate::alerts::notifications::secret_headers::{self, Sent};
                const VALUE: &str = "pipe-path-1234";
                let seen = Arc::new(Mutex::new(Vec::<String>::new()));
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let kept = seen.clone();
                tokio::spawn(async move {
                    while let Ok((mut sock, _)) = listener.accept().await {
                        let mut buf = vec![0u8; 65536];
                        let n = sock.read(&mut buf).await.unwrap_or(0);
                        let request = String::from_utf8_lossy(&buf[..n]).into_owned();
                        let line = request.lines().next().unwrap_or_default().to_string();
                        kept.lock().unwrap().push(request);
                        let body = format!("moved {line}");
                        let reply = format!(
                            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{port}/landed\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = sock.write_all(reply.as_bytes()).await;
                    }
                });
                let template = format!("http://127.0.0.1:{port}/in/{{{{secrets.P}}}}/hop");
                let endpoint = config::meta::destinations::Endpoint {
                    url: template.clone(),
                    ..Default::default()
                };
                let data = vec![Arc::new(serde_json::json!({"k": "v"}))];
                let timeout = std::time::Duration::from_secs(5);
                let metadata = dummy_metadata(0);
                let shown = |sent: Result<BatchSent, anyhow::Error>| match sent.unwrap() {
                    BatchSent::Delivered(body) => panic!("delivered: {body}"),
                    BatchSent::Failed(text) => text,
                };
                let unresolved = post_pipeline_batch(&metadata, &endpoint, None, &data, timeout);
                assert!(shown(unresolved.await).contains("not resolved"));
                let rendered =
                    config::meta::secret_refs::render_url_template(&template, |_| Some(VALUE))
                        .unwrap();
                let values = Arc::new(Sent::with_url(
                    infra::redact::Redactor::for_attempt([VALUE]),
                    template.clone(),
                    rendered,
                ));
                let post = post_pipeline_batch(
                    &metadata,
                    &endpoint,
                    Some(values.redactor()),
                    &data,
                    timeout,
                );
                let failed = shown(secret_headers::scoped(&values, post).await);
                assert!(!failed.contains(VALUE), "{failed}");
                let seen = seen.lock().unwrap().clone();
                assert_eq!(seen.len(), 1, "{seen:?}");
                assert!(
                    seen[0].starts_with(&format!("POST /in/{VALUE}/hop ")),
                    "{seen:?}"
                );
                assert!(!seen[0].to_lowercase().contains("\r\nreferer:"), "{seen:?}");
            },
        );
    }

    #[test]
    fn test_read_body_capped_echoes_a_peer_the_strict_policy_admits() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::test_read_body_capped_echoes_a_peer_the_strict_policy_admits"
            ),
            &[
                ("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32"),
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
            ],
            || async {
                let base = crate::ssrf_test_support::secret_server().await;
                assert_eq!(capped_body_from(&base).await, "secret");
            },
        );
    }

    #[tokio::test]
    async fn test_read_body_capped_stops_at_limit() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = "é".repeat(50_000);
            let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len());
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = sock.write_all(body.as_bytes()).await;
        });
        let res = reqwest::get(format!("http://127.0.0.1:{port}/"))
            .await
            .unwrap();
        let body = read_body_capped(res, 4097, None).await;
        assert_eq!(body.len(), 4096);
        assert!(body.chars().all(|c| c == 'é'));
    }

    #[test]
    fn test_http_step_error_of_a_test_run_carries_the_status_only() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::test_http_step_error_of_a_test_run_carries_the_status_only"
            ),
            &[("ZO_SSRF_ALLOW_LOOPBACK", "true")],
            || async {
                let base = crate::ssrf_test_support::secret_server().await;
                for (status_only, shown) in [(true, "500"), (false, "secret")] {
                    let res = reqwest::get(format!("{base}/fail")).await.unwrap();
                    let error = http_step_error(res, status_only, None).await;
                    assert!(error.contains(shown), "{error}");
                    assert_eq!(error.contains("secret"), !status_only, "{error}");
                }
            },
        );
    }

    #[tokio::test]
    async fn test_result_array_vrl_returning_non_array_reports_node_error() {
        let vrl = transform::compile_vrl_function(". = {\"not\": \"an array\"}", "org-1").unwrap();
        let runtime = CompiledFunctionRuntime::VRL(
            Box::new(VRLResultResolver {
                program: vrl.program,
                fields: vec![],
            }),
            true,
        );
        let node = ExecutableNode {
            id: "fn-1".to_string(),
            node_data: NodeData::Function(config::meta::pipeline::components::FunctionParams {
                name: "result_array_fn".to_string(),
                after_flatten: false,
                num_args: 0,
                raw_fn: None,
            }),
            children: vec![],
            is_disabled: false,
        };
        let (input_tx, input_rx) = channel(8);
        let (error_tx, mut error_rx) = channel(8);
        let channels = ProcessChannels {
            receiver: input_rx,
            child_senders: vec![],
            result_sender: None,
            error_sender: error_tx,
            inputs_sender: None,
            outputs_sender: None,
        };
        send_records(&input_tx, vec![json::json!({"a": 1})]).await;
        drop(input_tx);

        let result =
            process_node(dummy_metadata(1), node, Some(runtime), channels, Vec::new()).await;
        assert!(result.is_ok());
        let (node_id, _, message, ..) = error_rx.try_recv().expect("a node error is expected");
        assert_eq!(node_id, "fn-1");
        assert!(message.contains("array"), "{message}");
    }

    #[tokio::test]
    async fn test_leaf_node_refuses_dynamic_internal_destinations() {
        let node = ExecutableNode {
            id: "dest-1".to_string(),
            node_data: NodeData::Stream(StreamParams::new("org-1", "{target}", StreamType::Logs)),
            children: vec![],
            is_disabled: false,
        };
        let (input_tx, input_rx) = channel(4);
        let (result_tx, mut result_rx) = channel(4);
        let (error_tx, mut error_rx) = channel(4);
        let channels = ProcessChannels {
            receiver: input_rx,
            child_senders: vec![],
            result_sender: Some(result_tx),
            error_sender: error_tx,
            inputs_sender: None,
            outputs_sender: None,
        };
        send_records(
            &input_tx,
            vec![
                json::json!({"target": "_o2_ai_chat_events"}),
                json::json!({"target": "app"}),
            ],
        )
        .await;
        drop(input_tx);

        let stream_params = StreamParams::new("org-1", "{target}", StreamType::Logs);
        let mut busy = Duration::ZERO;
        process_stream_node(
            &stream_params,
            dummy_metadata(1),
            &node,
            channels,
            &mut busy,
        )
        .await;

        let (_, written, _) = result_rx.try_recv().expect("the user stream is written");
        assert_eq!(written.stream_name.as_str(), "app");
        assert!(result_rx.try_recv().is_err());
        let (_, _, err, ..) = error_rx.try_recv().expect("the internal write is reported");
        assert!(err.contains("_o2_ai_chat_events"), "{err}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 1)]
    async fn a_js_function_does_not_stall_the_other_tasks_on_its_worker() {
        const BURN_MS: u64 = 600;
        let js_config = compile_js_function(
            &format!(
                "var t = Date.now(); while (Date.now() - t < {BURN_MS}) {{}} row.done = true;"
            ),
            "off_worker_org",
        )
        .unwrap();

        let start = Instant::now();
        // Queued first on the only worker, so the eval holds it unless it declares the block.
        let eval = tokio::spawn(async move {
            apply_js_fn_off_worker(
                &js_config,
                json::json!({"a": 1}),
                "off_worker_org",
                std::slice::from_ref(&String::new()),
            )
        });
        let woke_after = Arc::new(AtomicU64::new(0));
        let ticker = {
            let woke_after = woke_after.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                woke_after.store(start.elapsed().as_millis() as u64, Ordering::SeqCst);
            })
        };

        let (record, error) = eval.await.unwrap();
        assert_eq!(error, None);
        assert_eq!(record["done"], json::json!(true));

        ticker.await.unwrap();
        let woke_after = woke_after.load(Ordering::SeqCst);
        assert!(
            woke_after < BURN_MS / 2,
            "the sleeping task only woke after {woke_after}ms, so the JavaScript eval held the worker"
        );
    }

    #[tokio::test]
    async fn a_cancelled_run_returns_only_after_every_node_task_has_drained() {
        struct CountsDrop(Arc<AtomicUsize>);
        impl Drop for CountsDrop {
            fn drop(&mut self) {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
        let dropped = Arc::new(AtomicUsize::new(0));
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..3 {
            let guard = CountsDrop(dropped.clone());
            tasks.spawn(async move {
                let _guard = guard;
                std::future::pending::<()>().await;
                NodeTaskOutput::Node(Ok(()))
            });
        }
        let cancel = CancellationToken::new();
        let trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            trigger.cancel();
        });

        let res = join_node_tasks(tasks, Some(&cancel)).await;

        assert!(
            matches!(res, Err(RunCancelled)),
            "a cancelled join must report the cancel"
        );
        assert_eq!(
            dropped.load(Ordering::SeqCst),
            3,
            "every node task must be dropped before the join returns"
        );
    }

    #[tokio::test]
    async fn a_run_without_a_cancel_token_is_unchanged() {
        let workflow = test_workflow(
            vec![
                Node::new(
                    "t1".to_string(),
                    NodeData::WorkflowTrigger,
                    0.0,
                    0.0,
                    "input".to_string(),
                ),
                Node::new(
                    "c1".to_string(),
                    NodeData::Condition(pass_all_condition()),
                    0.0,
                    0.0,
                    "default".to_string(),
                ),
            ],
            vec![Edge::new("t1".to_string(), "c1".to_string())],
        );
        let executable = ExecutablePipeline::new_from_workflow(&workflow)
            .await
            .expect("condition workflow must build");
        let record = json::json!({"severity": "high"});

        let without = executable
            .process_workflow("org-1", vec![record.clone()], None, Default::default())
            .await
            .expect("a run without a token must not fail");
        let with_idle_token = executable
            .process_workflow(
                "org-1",
                vec![record.clone()],
                None,
                WorkflowRunOptions {
                    cancel: Some(CancellationToken::new()),
                    ..Default::default()
                },
            )
            .await
            .expect("a run whose token never fires must not fail");

        assert!(without.errors.is_empty());
        assert_eq!(
            without.outputs.get("c1").and_then(|o| o.first()),
            Some(&record),
            "the condition must still forward the record"
        );
        assert_eq!(without.inputs, with_idle_token.inputs);
        assert_eq!(without.outputs, with_idle_token.outputs);
    }

    /// Holds every connection open without answering, counting each one as it arrives.
    #[cfg(feature = "enterprise")]
    async fn hanging_server(seen: Arc<AtomicUsize>, arrived: Arc<tokio::sync::Notify>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((sock, _)) = listener.accept().await {
                seen.fetch_add(1, Ordering::SeqCst);
                arrived.notify_one();
                held.push(sock);
            }
        });
        format!("http://127.0.0.1:{port}")
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_cancelled_run_sends_nothing_to_the_destination_after_abort() {
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_cancelled_run_sends_nothing_to_the_destination_after_abort"
            ),
            &[("ZO_SSRF_ALLOWED_CIDRS", "127.0.0.1/32")],
            || async {
                let seen = Arc::new(AtomicUsize::new(0));
                let arrived = Arc::new(tokio::sync::Notify::new());
                let base = hanging_server(seen.clone(), arrived.clone()).await;
                seed_pipeline_destination_with_url("org-1", "hanging", &format!("{base}/hold"));
                let executable =
                    ExecutablePipeline::new_from_workflow(&destination_workflow("hanging"))
                        .await
                        .expect("workflow must build");
                let cancel = CancellationToken::new();
                let options = WorkflowRunOptions {
                    cancel: Some(cancel.clone()),
                    ..Default::default()
                };

                let run = executable.process_workflow(
                    "org-1",
                    vec![json::json!({"n": 1})],
                    None,
                    options.clone(),
                );
                let cancel_on_arrival = async {
                    arrived.notified().await;
                    cancel.cancel();
                };
                let (res, ()) = tokio::time::timeout(Duration::from_secs(10), async {
                    tokio::join!(run, cancel_on_arrival)
                })
                .await
                .expect("a cancelled run must return without waiting for the destination");
                let err = res.err().expect("a cancelled run must not report success");
                assert!(
                    err.downcast_ref::<RunCancelled>().is_some(),
                    "the run must end as cancelled, got {err}"
                );

                let again = executable
                    .process_workflow("org-1", vec![json::json!({"n": 2})], None, options)
                    .await;
                assert!(
                    again
                        .err()
                        .is_some_and(|e| e.downcast_ref::<RunCancelled>().is_some()),
                    "a run whose token is already cancelled must end as cancelled"
                );
                tokio::time::sleep(Duration::from_millis(200)).await;
                assert_eq!(
                    seen.load(Ordering::SeqCst),
                    1,
                    "no destination request may start after the cancel"
                );
            },
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn remote_records_are_buffered_under_the_pipelines_own_org() {
        let _serial = BATCH_BUFFERS_TESTS.lock().await;
        for (pipeline_id, node_org) in [("pipe-remote-blank", ""), ("pipe-remote-other", "org-2")] {
            let remote = config::meta::stream::RemoteStreamParams {
                org_id: node_org.into(),
                destination_name: "dest".into(),
            };
            let node = ExecutableNode {
                id: "remote-1".to_string(),
                node_data: NodeData::RemoteStream(remote.clone()),
                children: vec![],
                is_disabled: false,
            };
            let metadata = ProcessMetadata {
                pipeline_id: pipeline_id.to_string(),
                ..dummy_metadata(0)
            };
            let (input_tx, _, _, channels) = build_test_channels(0, false);
            send_records(&input_tx, vec![json::json!({"k": "v"})]).await;
            drop(input_tx);

            process_remote_stream_node(&remote, metadata, &node, channels)
                .await
                .unwrap();

            let buffers = BATCH_BUFFERS.lock().await;
            let keys: Vec<_> = buffers
                .keys()
                .filter(|k| k.starts_with(&format!("{pipeline_id}:")))
                .collect();
            assert_eq!(keys, [&format!("{pipeline_id}:org-1:dest:default:remote")]);
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn take_due_records_takes_due_buffers_and_skips_empty_ones() {
        let buffer = |records: usize, age: Duration| {
            let mut b = BatchBuffer::new();
            b.add_records(vec![json::json!({"k": "v"}); records]);
            b.last_write = Instant::now().checked_sub(age).unwrap();
            b
        };
        for (force, expected) in [
            (false, vec![("full", 50)]),
            (true, vec![("full", 50), ("young", 1)]),
        ] {
            let mut buffers = HashMap::from([
                ("full".to_string(), buffer(50, Duration::ZERO)),
                ("young".to_string(), buffer(1, Duration::ZERO)),
                ("empty".to_string(), buffer(0, Duration::from_secs(10))),
            ]);
            let mut taken: Vec<_> = take_due_records(&mut buffers, force)
                .into_iter()
                .map(|(key, records)| (key, records.len()))
                .collect();
            taken.sort();
            let expected: Vec<_> = expected
                .into_iter()
                .map(|(key, len)| (key.to_string(), len))
                .collect();
            assert_eq!(taken, expected, "force={force}");
            assert!(
                buffers["empty"].last_write.elapsed() < Duration::from_secs(5),
                "an idle buffer restarts its window, force={force}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn flush_all_buffers_drops_buffers_of_unknown_pipelines_and_keeps_going() {
        if !crate::pipeline::tests::meta_store().await {
            return;
        }
        let _serial = BATCH_BUFFERS_TESTS.lock().await;
        let now = config::utils::time::now_micros();
        let keys = ["ghost-a", "ghost-b"].map(|id| format!("{id}-{now}:org-1:dest:default:remote"));
        {
            let mut buffers = BATCH_BUFFERS.lock().await;
            for key in &keys {
                let mut buffer = BatchBuffer::new();
                buffer.add_records(vec![json::json!({"k": "v"})]);
                buffers.insert(key.clone(), buffer);
            }
        }

        flush_all_buffers(true).await.unwrap();

        let buffers = BATCH_BUFFERS.lock().await;
        for key in &keys {
            assert!(!buffers.contains_key(key), "{key} kept");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_pipeline_batch_resolves_each_header_ref_once_and_never_shows_it() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            fetch_audits, licensed, local_secret, meta_store, unlicensed,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("pb_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "PIPE_KEY", "key-1234", &["hooks.invalid"]).await;
        let endpoint = config::meta::destinations::Endpoint {
            url: "https://hooks.invalid/ingest".to_string(),
            headers: Some(
                [("Authorization", "Bearer {{secrets.PIPE_KEY}}")]
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .into(),
            ),
            ..Default::default()
        };
        let mut metadata = dummy_metadata(0);
        metadata.org_id = org.clone();
        let data = [Arc::new(json::json!({"k": "v"}))];
        let timeout = std::time::Duration::from_secs(5);
        let send = || send_pipeline_batch(&metadata, "pipe", &endpoint, &data, timeout);

        let (sent, audits) = licensed(fetch_audits(send())).await;
        let Ok(BatchSent::Failed(error)) = sent else {
            panic!("hooks.invalid never answers");
        };
        assert_eq!(audits.len(), 1, "one fetch per batch: {audits:?}");
        assert_eq!(audits[0]["object_id"], "pipe");
        assert_eq!(audits[0]["slot"], "headers.Authorization");
        assert!(!error.contains("key-1234"), "{error}");

        let (sent, audits) = unlicensed(fetch_audits(send())).await;
        let Ok(BatchSent::Failed(error)) = sent else {
            panic!("the store is off");
        };
        assert!(error.contains("store_disabled"), "{error}");
        assert!(audits.is_empty());

        let mut plain = endpoint.clone();
        plain.headers = Some([("X-Team".to_string(), "ops".to_string())].into());
        let plain = send_pipeline_batch(&metadata, "pipe", &plain, &data, timeout);
        let (_, audits) = licensed(fetch_audits(plain)).await;
        assert!(audits.is_empty(), "a plain header never reaches the store");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_workflow_destination_with_a_ref_and_skip_tls_sends_nothing() {
        use config::meta::destinations::{Destination, Endpoint, Module};
        let endpoint = Endpoint {
            url: "https://1.1.1.1/ingest".to_string(),
            headers: Some([("X-Key".to_string(), "{{secrets.K}}".to_string())].into()),
            skip_tls_verify: true,
            ..Default::default()
        };
        let name = format!("refpipe_{}", config::ider::ksuid());
        let key = format!("org-1/{name}");
        common::infra::config::DESTINATIONS.insert(
            key.clone(),
            Destination {
                org_id: "org-1".to_string(),
                name: name.clone(),
                module: Module::Pipeline { endpoint },
                ..Default::default()
            },
        );
        let executable = ExecutablePipeline::new_from_workflow(&destination_workflow(&name))
            .await
            .expect("workflow must build");
        let result = executable
            .process_workflow(
                "org-1",
                vec![json::json!({"severity": "high"})],
                None,
                WorkflowRunOptions::default(),
            )
            .await
            .expect("run must complete");
        common::infra::config::DESTINATIONS.remove(&key);
        let messages: Vec<String> = result.errors["d1"]
            .errors
            .iter()
            .map(|(m, _)| m.clone())
            .collect();
        assert!(
            messages.iter().any(|m| m.contains("insecure_transport")),
            "{messages:?}"
        );
        assert!(!result.outputs.contains_key("d1"));
    }

    #[tokio::test]
    async fn a_value_the_echo_cap_would_split_is_hidden_whole() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut sock, _)) = listener.accept().await {
                let _ = sock.read(&mut [0u8; 4096]).await;
                let body = format!("{}key-1234 tail", "a".repeat(4090));
                let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len());
                let _ = sock.write_all(head.as_bytes()).await;
                // The cut lands between two chunks, inside the value.
                let _ = sock.write_all(&body.as_bytes()[..4096]).await;
                let _ = sock.flush().await;
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                let _ = sock.write_all(&body.as_bytes()[4096..]).await;
            }
        });
        let url = format!("http://127.0.0.1:{port}/");
        let redactor = infra::redact::Redactor::for_attempt(["key-1234"]);
        let res = reqwest::get(&url).await.unwrap();
        let shown = read_body_capped(res, 4096, Some(&redactor)).await;
        assert!(
            shown.len() <= 4096 && !shown.contains("key-"),
            "{}",
            &shown[4080..]
        );
        let res = reqwest::get(&url).await.unwrap();
        let plain = read_body_capped(res, 4096, None).await;
        assert!(
            plain.ends_with("key-12"),
            "without values the cut stays where it was"
        );
    }

    /// Linux only: the client trusts the test certificate through `SSL_CERT_FILE`.
    #[cfg(all(feature = "enterprise", target_os = "linux"))]
    #[test]
    fn a_saved_pipeline_ref_goes_out_resolved_and_its_echo_is_hidden() {
        let cert_path = match std::env::var_os("O2_SSRF_ISOLATED_TEST") {
            Some(_) => std::env::var("SSL_CERT_FILE").unwrap(),
            None => std::env::temp_dir()
                .join(format!("o2-pipe-tls-{}.pem", std::process::id()))
                .display()
                .to_string(),
        };
        crate::ssrf_test_support::isolated(
            concat!(
                module_path!(),
                "::a_saved_pipeline_ref_goes_out_resolved_and_its_echo_is_hidden"
            ),
            &[
                ("ZO_SSRF_ALLOW_LOOPBACK", "true"),
                ("SSL_CERT_FILE", &cert_path),
            ],
            || saved_pipeline_ref_case(cert_path.clone()),
        );
    }

    #[cfg(all(feature = "enterprise", target_os = "linux"))]
    async fn saved_pipeline_ref_case(cert_path: String) {
        use config::meta::destinations::{Destination, Endpoint, Module};
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, fetch_audits, licensed, local_secret, meta_store,
        };

        use crate::alerts::destinations::save_by;
        if !meta_store().await {
            return;
        }
        let (base, seen) =
            crate::ssrf_test_support::tls_echo_server(std::path::Path::new(&cert_path)).await;
        let org = format!("pt_{}", config::ider::ksuid().to_lowercase());
        let host = base.trim_start_matches("https://").to_string();
        local_secret(&org, "PIPE_KEY", "key-1234", &[host.as_str()]).await;
        let row = Destination {
            org_id: org.clone(),
            name: "pipe".to_string(),
            module: Module::Pipeline {
                endpoint: Endpoint {
                    url: format!("{base}/ingest"),
                    headers: Some(
                        [("x-key".to_string(), "{{secrets.PIPE_KEY}}".to_string())].into(),
                    ),
                    ..Default::default()
                },
            },
            ..Default::default()
        };
        let denied = licensed(as_member(save_by("", row.clone(), true, "u"))).await;
        assert!(matches!(
            denied,
            Err(db::alerts::destinations::DestinationError::SecretRef(
                "use_denied"
            ))
        ));
        let stored = || infra::table::destinations::get(&org, "pipe");
        assert!(
            stored().await.unwrap().is_none(),
            "a refused save writes nothing"
        );
        licensed(as_admin(save_by("", row, true, "u")))
            .await
            .unwrap();
        let Some(Destination {
            module: Module::Pipeline { endpoint },
            ..
        }) = stored().await.unwrap()
        else {
            panic!("the saved pipeline row");
        };

        let mut metadata = dummy_metadata(0);
        metadata.org_id = org.clone();
        let data = [Arc::new(json::json!({"k": "v"}))];
        let timeout = std::time::Duration::from_secs(5);
        let send = send_pipeline_batch(&metadata, "pipe", &endpoint, &data, timeout);
        let (sent, audits) = licensed(fetch_audits(send)).await;
        assert_eq!(seen.lock().unwrap().clone(), ["key-1234"], "sent resolved");
        assert_eq!(audits.len(), 1, "{audits:?}");
        let Ok(BatchSent::Failed(error)) = sent else {
            panic!("the receiver answers 401");
        };
        assert!(
            error.contains("invalid token [REDACTED]") && !error.contains("key-1234"),
            "{error}"
        );
    }
}
