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

use opentelemetry::{propagation::Extractor, trace::TraceContextExt};
use tracing_opentelemetry::OpenTelemetrySpanExt;

pub struct MetadataMap<'a>(pub &'a tonic::metadata::MetadataMap);

impl Extractor for MetadataMap<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(|metadata| metadata.to_str().ok())
    }

    fn keys(&self) -> Vec<&str> {
        self.0
            .keys()
            .map(|key| match key {
                tonic::metadata::KeyRef::Ascii(value) => value.as_str(),
                tonic::metadata::KeyRef::Binary(value) => value.as_str(),
            })
            .collect()
    }
}

/// Attach `parent_cx` to `span` when it is in the trace `trace_id` names, else a remote parent
/// built from that id. A no-op once `span` was entered, as in a `#[tracing::instrument]` body.
pub fn set_parent_or_trace_id(
    span: &tracing::Span,
    parent_cx: opentelemetry::Context,
    trace_id: &str,
) {
    let cx = if let Some(base) = logical_trace_id_base(trace_id)
        && parent_cx.span().span_context().trace_id().to_string() != base
    {
        // same synthetic-traceparent trick get_or_create_trace_id uses for RUM headers
        let carrier = std::collections::HashMap::from([(
            "traceparent".to_string(),
            format!("00-{base}-{}-01", config::ider::generate_span_id()),
        )]);
        opentelemetry::global::get_text_map_propagator(|prop| prop.extract(&carrier))
    } else {
        parent_cx
    };
    let _ = span.set_parent(cx);
}

// 32-hex base of `{base}-{n}-{suffix}` sub-search ids, lowercased for the W3C propagator
fn logical_trace_id_base(trace_id: &str) -> Option<String> {
    let base = trace_id.split('-').next().unwrap_or_default();
    (base.len() == 32
        && base.chars().all(|c| c.is_ascii_hexdigit())
        && !base.chars().all(|c| c == '0'))
    .then(|| base.to_ascii_lowercase())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_logical_trace_id_base() {
        assert_eq!(
            logical_trace_id_base("01a05c4446cc71ac872a7b594bcdc883").as_deref(),
            Some("01a05c4446cc71ac872a7b594bcdc883")
        );
        assert_eq!(
            logical_trace_id_base("01a05c4446cc71ac872a7b594bcdc883-7-yQou3Fe").as_deref(),
            Some("01a05c4446cc71ac872a7b594bcdc883")
        );
        // uppercase is accepted but lowercased for the W3C propagator
        assert_eq!(
            logical_trace_id_base("01A05C4446CC71AC872A7B594BCDC883").as_deref(),
            Some("01a05c4446cc71ac872a7b594bcdc883")
        );
        assert_eq!(logical_trace_id_base(""), None);
        assert_eq!(logical_trace_id_base("abc123"), None);
        assert_eq!(
            logical_trace_id_base("00000000000000000000000000000000"),
            None
        );
        assert_eq!(
            logical_trace_id_base("01a05c4446cc71ac872a7b594bcdc88z"),
            None
        );
    }
}
