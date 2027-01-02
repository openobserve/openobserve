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

use std::sync::LazyLock;

use arrow_schema::{DataType, Field};

/// Sentinel column whose presence indicates the new `gen_ai_*` schema.
pub const GEN_AI_SENTINEL_COLUMN: &str = "gen_ai_usage_input_tokens";

/// Stored column holding a span's Gen-AI operation (`chat`, `invoke_agent`, ...).
pub const GEN_AI_OPERATION_NAME_COLUMN: &str = "gen_ai_operation_name";

/// Operations that are LLM calls: the spans ingest prices and trace/session totals sum.
pub const GENERATION_GEN_AI_OPERATIONS: &[&str] =
    &["chat", "text_completion", "generate_content", "embeddings"];

/// Stored column holding a span's [`GenAiSpanRole`], written once at trace ingest.
pub const GEN_AI_SPAN_ROLE_COLUMN: &str = "gen_ai_span_role";

/// Stored column naming the top-level agent a span's usage rolls up to. A subagent's spans
/// name their main agent here and their own agent in `gen_ai_agent_name`.
pub const GEN_AI_ROOT_AGENT_NAME_COLUMN: &str = "gen_ai_root_agent_name";

/// Stored column holding the root agent's stable id, on spans whose producer reports one.
pub const GEN_AI_ROOT_AGENT_ID_COLUMN: &str = "gen_ai_root_agent_id";

/// Required fields for the new (gen_ai_*) schema. If any are missing, the
/// query is rejected with a clear error.
pub const REQUIRED_GEN_AI_FIELDS: &[&str] = &[
    "gen_ai_usage_input_tokens",
    "gen_ai_usage_output_tokens",
    "gen_ai_usage_cost",
    "gen_ai_response_model",
];

/// Optional fields for the new (gen_ai_*) schema. Missing optional fields
/// produce `None` in the API response; the column is omitted from SQL.
pub const OPTIONAL_GEN_AI_FIELDS: &[&str] = &[
    "gen_ai_input_messages",
    "gen_ai_output_messages",
    "gen_ai_usage_total_tokens",
    "gen_ai_usage_cache_read_input_tokens",
    "gen_ai_usage_cache_creation_input_tokens",
    "gen_ai_usage_cost_cache_read_input",
    "gen_ai_usage_cost_cache_creation_input",
    "gen_ai_usage_cost_estimated_without_cache",
    "gen_ai_usage_cost_cache_read_savings",
    "gen_ai_usage_cost_net_cache_impact",
];

/// Required fields for the legacy (llm_*) schema.
pub const REQUIRED_LLM_FIELDS: &[&str] = &[
    "llm_usage_tokens_input",
    "llm_usage_tokens_output",
    "llm_usage_cost_total",
    "llm_model_name",
];

/// Optional fields for the legacy (llm_*) schema.
pub const OPTIONAL_LLM_FIELDS: &[&str] = &["llm_input", "llm_output", "llm_usage_tokens_total"];

/// Gen-AI/LLM columns the product reads; every traces UDS keeps them (issue #16307, item 1).
pub const GEN_AI_UDS_KEEP_FIELDS: &[&str] = &[
    crate::meta::model_pricing::COST_STATUS_COLUMN,
    "gen_ai_operation_name",
    GEN_AI_SPAN_ROLE_COLUMN,
    "gen_ai_response_model",
    "gen_ai_provider_name",
    "gen_ai_agent_name",
    "gen_ai_agent_id",
    GEN_AI_ROOT_AGENT_NAME_COLUMN,
    GEN_AI_ROOT_AGENT_ID_COLUMN,
    "gen_ai_agent_env",
    "gen_ai_agent_version",
    "gen_ai_input_messages",
    "gen_ai_output_messages",
    "gen_ai_system_instructions",
    "gen_ai_tool_name",
    "gen_ai_tool_input",
    "gen_ai_tool_output",
    "user_id",
    "gen_ai_conversation_id",
    "gen_ai_request_model",
    "gen_ai_prompt_name",
    "gen_ai_prompt_version",
    "gen_ai_prompt_label",
    "gen_ai_usage_input_tokens",
    "gen_ai_usage_output_tokens",
    "gen_ai_usage_prompt_tokens",
    "gen_ai_usage_completion_tokens",
    "gen_ai_usage_total_tokens",
    "gen_ai_usage_cache_read_input_tokens",
    "gen_ai_usage_cache_creation_input_tokens",
    "gen_ai_usage_reasoning_output_tokens",
    "gen_ai_response_time_to_first_chunk",
    "gen_ai_usage_cost",
    "gen_ai_usage_cost_usd",
    "gen_ai_usage_cost_input",
    "gen_ai_usage_cost_output",
    "gen_ai_usage_cost_cache_read_input",
    "gen_ai_usage_cost_cache_creation_input",
    "gen_ai_usage_cost_estimated_without_cache",
    "gen_ai_usage_cost_cache_read_savings",
    "gen_ai_usage_cost_net_cache_impact",
    // product reads outside the provisioned canonical set
    "gen_ai_system",
    "gen_ai_completion_start_time",
    "gen_ai_user_id",
    "gen_ai_model_name",
    "gen_ai_tool_call_id",
    "gen_ai_tool_call_arguments",
    "gen_ai_tool_call_result",
    "session_id",
    "llm_session_id",
    "llm_user_id",
    // skill and MCP usage (Insights reads them at query time; not provisioned)
    "gen_ai_skill_name",
    "gen_ai_skill_resource_name",
    "gen_ai_skill_source_uri",
    "mcp_method_name",
    "server_address",
    "server_port",
    "error_type",
    // legacy llm_* schema reads
    "llm_usage_tokens_input",
    "llm_usage_tokens_output",
    "llm_usage_cost_total",
    "llm_model_name",
    "llm_input",
    "llm_output",
    "llm_usage_tokens_total",
    "llm_request_parameters",
    "llm_request_type",
    "llm_agent_id",
    "llm_tool_call_id",
    "llm_observation_type",
    "llm_evaluation_quality_score",
    "llm_evaluation_relevance",
    "llm_evaluation_completeness",
    "llm_evaluation_tool_effectiveness",
    "llm_evaluation_groundedness",
    "llm_evaluation_safety",
    "llm_evaluation_duration_ms",
    "llm_evaluation_commentary",
    "llm_evaluator_name",
    "llm_evaluator_version",
    "llm_evaluator_type",
];

/// Arrow columns provisioned on LLM streams, named per OTEL Gen-AI semconv after flattening.
pub static GEN_AI_SCHEMA_FIELDS: LazyLock<Vec<Field>> = LazyLock::new(|| {
    vec![
        Field::new("gen_ai_operation_name", DataType::Utf8, true),
        Field::new(GEN_AI_SPAN_ROLE_COLUMN, DataType::Utf8, true),
        Field::new("gen_ai_response_model", DataType::Utf8, true),
        Field::new("gen_ai_provider_name", DataType::Utf8, true),
        Field::new("gen_ai_agent_name", DataType::Utf8, true),
        Field::new("gen_ai_agent_id", DataType::Utf8, true),
        Field::new(GEN_AI_ROOT_AGENT_NAME_COLUMN, DataType::Utf8, true),
        Field::new(GEN_AI_ROOT_AGENT_ID_COLUMN, DataType::Utf8, true),
        // Registry write-back columns; provisioned so version-scoped queries never hit "No field
        // named".
        Field::new("gen_ai_agent_env", DataType::Utf8, true),
        Field::new("gen_ai_agent_version", DataType::Utf8, true),
        Field::new("gen_ai_input_messages", DataType::Utf8, true),
        Field::new("gen_ai_output_messages", DataType::Utf8, true),
        Field::new("gen_ai_system_instructions", DataType::Utf8, true),
        // Session span SQL always selects this, so a chat with no tool call still has the column.
        Field::new("gen_ai_tool_name", DataType::Utf8, true),
        Field::new("user_id", DataType::Utf8, true),
        Field::new("gen_ai_conversation_id", DataType::Utf8, true),
        Field::new("gen_ai_request_model", DataType::Utf8, true),
        // Prompt Management attribution; label is only written for label-resolved calls.
        Field::new("gen_ai_prompt_name", DataType::Utf8, true),
        Field::new("gen_ai_prompt_version", DataType::Utf8, true),
        Field::new("gen_ai_prompt_label", DataType::Utf8, true),
        // Written only for unpriced/approximate spans, so provision it for the readers.
        Field::new(
            crate::meta::model_pricing::COST_STATUS_COLUMN,
            DataType::Utf8,
            true,
        ),
        Field::new("gen_ai_usage_input_tokens", DataType::Int64, true),
        Field::new("gen_ai_usage_output_tokens", DataType::Int64, true),
        Field::new("gen_ai_usage_total_tokens", DataType::Int64, true),
        Field::new(
            "gen_ai_usage_cache_read_input_tokens",
            DataType::Int64,
            true,
        ),
        Field::new(
            "gen_ai_usage_cache_creation_input_tokens",
            DataType::Int64,
            true,
        ),
        Field::new(
            "gen_ai_usage_reasoning_output_tokens",
            DataType::Int64,
            true,
        ),
        Field::new(
            "gen_ai_response_time_to_first_chunk",
            DataType::Float64,
            true,
        ),
        Field::new("gen_ai_usage_cost", DataType::Float64, true),
        Field::new("gen_ai_usage_cost_input", DataType::Float64, true),
        Field::new("gen_ai_usage_cost_output", DataType::Float64, true),
        Field::new(
            "gen_ai_usage_cost_cache_read_input",
            DataType::Float64,
            true,
        ),
        Field::new(
            "gen_ai_usage_cost_cache_creation_input",
            DataType::Float64,
            true,
        ),
        Field::new(
            "gen_ai_usage_cost_estimated_without_cache",
            DataType::Float64,
            true,
        ),
        Field::new(
            "gen_ai_usage_cost_cache_read_savings",
            DataType::Float64,
            true,
        ),
        Field::new(
            "gen_ai_usage_cost_net_cache_impact",
            DataType::Float64,
            true,
        ),
    ]
});

/// Derived at ingest, already flattened; a same-named user attribute gets an `attr_` prefix.
pub const INFER_SERVICE_NAME: &str = "infer_service_name";
pub const INFER_SERVICE_TYPE: &str = "infer_service_type";
pub const INFER_SERVICE_SYSTEM: &str = "infer_service_system";

/// Service-graph join keys; unlike `infer_service_*` they keep IP literals, to join on.
pub const INFER_PEER_KEY: &str = "infer_peer_key";
pub const INFER_PEER_PORT: &str = "infer_peer_port";
pub const INFER_PEER_IP: &str = "infer_peer_ip";
pub const INFER_SELF_KEY: &str = "infer_self_key";
pub const INFER_SELF_PORT: &str = "infer_self_port";
pub const INFER_SELF_IP: &str = "infer_self_ip";

/// `infer_service_type` values.
pub const INFER_TYPE_DATABASE: &str = "database";
pub const INFER_TYPE_QUEUE: &str = "queue";
pub const INFER_TYPE_RPC: &str = "rpc";
pub const INFER_TYPE_EXTERNAL: &str = "external";

/// Every derived identity column; they are keys, so a user-defined schema always keeps them.
pub const ALL_INFER_FIELDS: [&str; 9] = [
    INFER_SERVICE_NAME,
    INFER_SERVICE_TYPE,
    INFER_SERVICE_SYSTEM,
    INFER_PEER_KEY,
    INFER_PEER_PORT,
    INFER_PEER_IP,
    INFER_SELF_KEY,
    INFER_SELF_PORT,
    INFER_SELF_IP,
];

/// How a span's usage and cost take part in totals. Ingest decides it from the span's emitter.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GenAiSpanRole {
    /// One model call; its usage and cost are its own.
    Call,
    /// Rolls up its descendants' usage (agent, workflow, chain).
    Aggregate,
    /// Encloses one call and carries at most a copy of its usage.
    Wrapper,
    /// The same call is reported by another span.
    Duplicate,
    /// Not a model call: tool, retrieval, guardrail, unclassified.
    Other,
}

impl GenAiSpanRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Call => "call",
            Self::Aggregate => "aggregate",
            Self::Wrapper => "wrapper",
            Self::Duplicate => "duplicate",
            Self::Other => "other",
        }
    }
}

pub mod session {
    use std::collections::HashSet;

    use arrow_schema::Schema;
    use serde_json::Value;

    use crate::TIMESTAMP_COL_NAME;
    pub use crate::utils::sql::{escape_sql_string, quote_identifier, quote_sql_string};

    pub const SESSION_ID_COLUMNS: &[&str] = &[
        "session_id",
        "gen_ai_conversation_id",
        "llm_session_id",
        "gen_ai.conversation.id",
    ];

    pub fn session_id_columns(schema: &Schema) -> Vec<String> {
        SESSION_ID_COLUMNS
            .iter()
            .filter(|column| schema.field_with_name(column).is_ok())
            .map(|column| (*column).to_string())
            .collect()
    }

    pub fn trace_ids_sql(
        stream: &str,
        session_columns: &[String],
        session_id: &str,
        ingest_cutoff_us: Option<i64>,
    ) -> String {
        let quoted_session_id = quote_sql_string(session_id);
        let predicate = session_columns
            .iter()
            .map(|column| format!("{} = {}", quote_identifier(column), quoted_session_id))
            .collect::<Vec<_>>()
            .join(" OR ");
        format!(
            "SELECT trace_id, min({}) as zo_sql_timestamp \
             FROM {} \
             WHERE ({predicate}){} \
             GROUP BY trace_id \
             ORDER BY zo_sql_timestamp DESC, trace_id ASC",
            quote_identifier(TIMESTAMP_COL_NAME),
            quote_identifier(stream),
            ingest_cutoff_predicate(ingest_cutoff_us),
        )
    }

    /// An ingest-time upper bound appended to evidence queries: rows ingested
    /// at or after the cutoff are excluded, so hydration cannot mix evidence
    /// that arrived after an evaluation run's frozen boundary into that run.
    fn ingest_cutoff_predicate(ingest_cutoff_us: Option<i64>) -> String {
        ingest_cutoff_us.map_or_else(String::new, |cutoff_us| {
            format!(
                " AND {} < {cutoff_us}",
                quote_identifier(crate::O2_INGEST_TS_COL_NAME)
            )
        })
    }

    pub fn trace_ids_from_hits(hits: &[Value]) -> Vec<String> {
        let mut seen = HashSet::with_capacity(hits.len());
        let mut trace_ids = Vec::with_capacity(hits.len());
        for hit in hits {
            let Some(trace_id) = hit.get("trace_id").and_then(Value::as_str) else {
                continue;
            };
            if trace_id.trim().is_empty() || !seen.insert(trace_id.to_string()) {
                continue;
            }
            trace_ids.push(trace_id.to_string());
        }
        trace_ids
    }

    pub fn key_in_predicate<'a>(column: &str, values: impl IntoIterator<Item = &'a str>) -> String {
        let values = values
            .into_iter()
            .map(quote_sql_string)
            .collect::<Vec<_>>()
            .join(", ");
        format!("{} IN ({values})", quote_identifier(column))
    }

    pub fn trace_id_predicate(trace_ids: &[String]) -> String {
        key_in_predicate("trace_id", trace_ids.iter().map(String::as_str))
    }

    pub fn span_rows_sql(
        stream: &str,
        trace_ids: &[String],
        ingest_cutoff_us: Option<i64>,
    ) -> String {
        format!(
            "SELECT * FROM {} WHERE {}{} ORDER BY {} ASC, _o2_ingest_ts ASC, trace_id ASC, span_id ASC",
            quote_identifier(stream),
            trace_id_predicate(trace_ids),
            ingest_cutoff_predicate(ingest_cutoff_us),
            quote_identifier(TIMESTAMP_COL_NAME),
        )
    }

    #[cfg(test)]
    mod tests {
        use arrow_schema::{DataType, Field};
        use serde_json::json;

        use super::*;

        #[test]
        fn resolves_all_supported_columns_in_mixed_schema() {
            let schema = Schema::new(vec![
                Field::new("gen_ai_conversation_id", DataType::Utf8, true),
                Field::new("llm_session_id", DataType::Utf8, true),
            ]);

            assert_eq!(
                session_id_columns(&schema),
                vec![
                    "gen_ai_conversation_id".to_string(),
                    "llm_session_id".to_string()
                ]
            );
        }

        #[test]
        fn phase_one_uses_exact_identity_across_supported_columns() {
            let sql = trace_ids_sql(
                "traces",
                &[
                    "gen_ai_conversation_id".to_string(),
                    "llm_session_id".to_string(),
                ],
                "session-'1",
                None,
            );

            assert!(sql.contains("\"gen_ai_conversation_id\" = 'session-''1'"));
            assert!(!sql.contains("_o2_ingest_ts"));
            assert!(sql.contains("OR \"llm_session_id\" = 'session-''1'"));
            assert!(sql.contains("GROUP BY trace_id"));
            assert!(sql.contains("ORDER BY zo_sql_timestamp DESC, trace_id ASC"));
        }

        #[test]
        fn evidence_queries_apply_the_frozen_ingest_cutoff() {
            let sql = trace_ids_sql(
                "traces",
                &["llm_session_id".to_string()],
                "session-1",
                Some(1_000_000),
            );
            assert!(sql.contains("AND \"_o2_ingest_ts\" < 1000000 GROUP BY"));

            let sql = span_rows_sql("traces", &["abc-123".to_string()], Some(1_000_000));
            assert!(sql.contains("AND \"_o2_ingest_ts\" < 1000000 ORDER BY"));
        }

        #[test]
        fn phase_two_selects_all_rows_for_discovered_traces() {
            let sql = span_rows_sql(
                "traces",
                &["abc-123".to_string(), "def-456".to_string()],
                None,
            );

            assert!(sql.contains("SELECT *"));
            assert!(sql.contains("\"trace_id\" IN ('abc-123', 'def-456')"));
            assert!(!sql.contains("session_id"));
            assert!(sql.contains(
                "ORDER BY \"_timestamp\" ASC, _o2_ingest_ts ASC, trace_id ASC, span_id ASC"
            ));
        }

        #[test]
        fn trace_ids_remain_exact_and_are_deduplicated() {
            let hits = vec![
                json!({"trace_id": "abc-123"}),
                json!({"trace_id": "abc-123"}),
                json!({"trace_id": "bad';drop"}),
                json!({"trace_id": " exact-with-space "}),
            ];

            assert_eq!(
                trace_ids_from_hits(&hits),
                vec!["abc-123", "bad';drop", " exact-with-space "]
            );
            assert!(trace_id_predicate(&trace_ids_from_hits(&hits)).contains("'bad'';drop'"));
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    #[test]
    fn uds_keep_list_covers_provisioned_and_query_columns() {
        let keep: HashSet<&str> = GEN_AI_UDS_KEEP_FIELDS.iter().copied().collect();
        for field in GEN_AI_SCHEMA_FIELDS.iter() {
            assert!(keep.contains(field.name().as_str()), "{}", field.name());
        }
        for list in [
            REQUIRED_GEN_AI_FIELDS,
            OPTIONAL_GEN_AI_FIELDS,
            REQUIRED_LLM_FIELDS,
            OPTIONAL_LLM_FIELDS,
        ] {
            for name in list {
                assert!(keep.contains(name), "{name}");
            }
        }
        for name in ["session_id", "gen_ai_conversation_id", "llm_session_id"] {
            assert!(keep.contains(name), "{name}");
        }
    }

    #[test]
    fn uds_keep_list_keeps_skill_and_mcp_columns() {
        let keep: HashSet<&str> = GEN_AI_UDS_KEEP_FIELDS.iter().copied().collect();
        for name in [
            "gen_ai_skill_name",
            "gen_ai_skill_resource_name",
            "gen_ai_skill_source_uri",
            "mcp_method_name",
            "server_address",
            "server_port",
            "error_type",
        ] {
            assert!(keep.contains(name), "{name}");
            assert!(
                GEN_AI_SCHEMA_FIELDS.iter().all(|f| f.name() != name),
                "{name} must not be provisioned"
            );
        }
    }
}
