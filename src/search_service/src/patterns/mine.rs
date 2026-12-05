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
use config::meta::stream::StreamType;
use config::{meta::search::Response, utils::json};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    log_patterns::{PatternAccumulator, PatternExtractionConfig, extract_patterns_from_stream},
};

#[cfg(feature = "enterprise")]
use super::extraction_size;
#[cfg(feature = "enterprise")]
use crate::sql::visitor::histogram_interval::{
    convert_histogram_interval_to_seconds, generate_histogram_interval,
};

/// The miner settings: the streams' FTS fields in priority order and the sample cap.
#[cfg(feature = "enterprise")]
pub(super) async fn pattern_config(
    trace_id: &str,
    org_id: &str,
    stream_names: &[String],
    size: i64,
) -> PatternExtractionConfig {
    let mut all_fts_fields = Vec::new();
    for stream_name in stream_names {
        if let Ok(schema) = infra::schema::get(org_id, stream_name, StreamType::Logs).await {
            let stream_settings = infra::schema::unwrap_stream_settings(&schema);
            let fts_fields = infra::schema::get_stream_setting_fts_fields(&stream_settings);
            let configured = stream_settings
                .as_ref()
                .map(|s| s.full_text_search_keys.as_slice())
                .unwrap_or_default();
            all_fts_fields.extend(order_fts_fields_for_patterns(configured, fts_fields));
        }
    }
    // The miner takes the first usable field, so keep priority order.
    let mut seen = std::collections::HashSet::new();
    all_fts_fields.retain(|f| seen.insert(f.clone()));
    log::info!(
        "[PATTERNS trace_id {trace_id}] Using FTS fields for pattern extraction: {all_fts_fields:?}",
    );

    let o2_config = get_o2_config();
    let max_logs = extraction_size(
        size,
        o2_config.log_patterns.max_logs_for_extraction,
        config::get_config().limit.query_default_limit,
    ) as usize;
    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern extraction config: max_logs={max_logs}, min_cluster={}, threshold={}, min_field_len={}",
        o2_config.log_patterns.min_cluster_size,
        o2_config.log_patterns.similarity_threshold,
        o2_config.log_patterns.min_field_length
    );
    PatternExtractionConfig::default()
        .with_fts_fields(all_fts_fields)
        .with_max_logs(max_logs)
}

/// Clusters the sampled rows; None when the miner fails or nothing partial needs reporting.
#[cfg(feature = "enterprise")]
pub(super) async fn mine_patterns(
    trace_id: &str,
    config: PatternExtractionConfig,
    sample: &[Response],
    all_streams: String,
    histogram_interval: i64,
    (start_time, end_time): (i64, i64),
) -> Option<json::Value> {
    let mut accumulator = PatternAccumulator::new(config.clone());
    let mut total_scan_records = 0;
    for response in sample {
        accumulator.add_slice(&response.hits, response.total);
        total_scan_records += response.scan_records;
    }
    let stats = accumulator.stats();
    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern accumulator stats: {} logs accumulated from {} seen by accumulator, {total_scan_records} total scanned with sampling (sampled: {})",
        stats.accumulated_logs,
        stats.total_logs_seen,
        stats.was_sampled
    );
    if stats.accumulated_logs == 0 {
        log::info!("[PATTERNS trace_id {trace_id}] No logs accumulated for pattern extraction");
        return empty_partial_patterns(sample);
    }

    // Pattern queries carry no histogram() call, so the sparkline interval usually comes from the
    // window.
    let pattern_histogram_interval = if histogram_interval > 0 {
        histogram_interval
    } else {
        convert_histogram_interval_to_seconds(generate_histogram_interval((start_time, end_time)))
            .unwrap_or(0)
    };
    let patterns = match extract_patterns_from_stream(
        trace_id,
        accumulator,
        all_streams,
        config,
        stats.total_logs_seen,
        start_time,
        end_time,
        pattern_histogram_interval,
    )
    .await
    {
        Ok(patterns) => patterns,
        Err(e) => {
            log::error!("[PATTERNS trace_id {trace_id}] Pattern extraction failed: {e}");
            return None;
        }
    };
    let mut patterns_json = match json::to_value(&patterns) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[PATTERNS trace_id {trace_id}] Failed to serialize patterns: {e}");
            return None;
        }
    };
    tag_partial_extraction(&mut patterns_json, sample);
    log::info!(
        "[PATTERNS trace_id {trace_id}] Extracted {} patterns",
        patterns.patterns.len()
    );
    Some(patterns_json)
}

/// Orders FTS fields for pattern mining: configured keys first, then `message`/`log`,
/// then the rest. The miner takes the first field long enough, so order picks the text.
fn order_fts_fields_for_patterns(configured: &[String], all: Vec<String>) -> Vec<String> {
    let mut ordered: Vec<String> = Vec::with_capacity(all.len() + configured.len());
    let preferred = configured
        .iter()
        .map(String::as_str)
        .chain(["message", "log"]);
    for name in preferred {
        if (all.iter().any(|f| f == name) || configured.iter().any(|f| f == name))
            && !ordered.iter().any(|f| f == name)
        {
            ordered.push(name.to_string());
        }
    }
    for name in all {
        if !ordered.contains(&name) {
            ordered.push(name);
        }
    }
    ordered
}

fn tag_partial_extraction(patterns: &mut json::Value, results: &[Response]) {
    let mut reasons: Vec<String> = Vec::new();
    let mut partial = false;
    for r in results {
        partial |= r.is_partial;
        for reason in &r.function_error {
            if !reasons.contains(reason) {
                reasons.push(reason.clone());
            }
        }
    }
    if !partial {
        return;
    }
    if let Some(obj) = patterns.as_object_mut() {
        obj.insert("is_partial".to_string(), true.into());
        obj.insert("function_error".to_string(), reasons.into());
    }
}

/// An empty Patterns body carrying the partial reasons, so a window cut or failed slice is
/// not lost when the surviving slices returned no rows. None when nothing was partial.
fn empty_partial_patterns(results: &[Response]) -> Option<json::Value> {
    let mut body = serde_json::json!({
        "patterns": [],
        "statistics": {
            "total_logs_analyzed": 0,
            "total_patterns_found": 0,
            "coverage_percentage": 0.0,
            "extraction_time_ms": 0
        }
    });
    tag_partial_extraction(&mut body, results);
    body.get("is_partial").is_some().then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::streaming::execution::apply_range_warning;

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn fts_order_prefers_message_over_alphabetical_error() {
        let all = names(&["content", "error", "log", "message"]);
        assert_eq!(
            order_fts_fields_for_patterns(&[], all),
            names(&["message", "log", "content", "error"])
        );
    }

    #[test]
    fn fts_order_puts_configured_keys_first_in_order() {
        let all = names(&["error", "message", "yy_text", "zz_text"]);
        let configured = names(&["zz_text", "yy_text"]);
        assert_eq!(
            order_fts_fields_for_patterns(&configured, all),
            names(&["zz_text", "yy_text", "message", "error"])
        );
    }

    #[test]
    fn test_empty_partial_patterns_keeps_warning_without_rows() {
        let mut r = Response::default();
        apply_range_warning(&mut r, "clamped", 5, 9);
        let body = empty_partial_patterns(&[r]).unwrap();
        assert_eq!(body["is_partial"], true);
        assert_eq!(body["function_error"][0], "clamped");
        assert_eq!(body["patterns"].as_array().unwrap().len(), 0);
        assert!(empty_partial_patterns(&[Response::default()]).is_none());
    }
}
