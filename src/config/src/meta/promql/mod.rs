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

use std::borrow::Cow;

use arrow_schema::Schema;
use hashbrown::HashMap;
use proto::prometheus_rpc;
use regex::Regex;
use serde::{Deserialize, Deserializer, Serialize};
use strum::Display;
use utoipa::ToSchema;

use crate::{
    meta::search::{SearchEventContext, SearchEventType},
    stats::MemorySize,
};

/// Custom deserializer that accepts either a comma-separated string or a string array
fn deserialize_string_or_vec<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: Deserializer<'de>,
{
    use serde::de::{self, SeqAccess, Visitor};

    struct StringOrVec;

    impl<'de> Visitor<'de> for StringOrVec {
        type Value = Vec<String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a string or array of strings")
        }

        fn visit_str<E>(self, value: &str) -> Result<Self::Value, E>
        where
            E: de::Error,
        {
            if value.is_empty() {
                Ok(Vec::new())
            } else {
                Ok(value.split(',').map(|s| s.trim().to_string()).collect())
            }
        }

        fn visit_seq<A>(self, mut seq: A) -> Result<Self::Value, A::Error>
        where
            A: SeqAccess<'de>,
        {
            let mut vec = Vec::new();
            while let Some(item) = seq.next_element::<String>()? {
                vec.push(item);
            }
            Ok(vec)
        }
    }

    deserializer.deserialize_any(StringOrVec)
}

pub mod grpc;
pub mod index;
pub mod response_schema;
pub mod value;

pub use index::MetricsBlockScan;

pub const NAME_LABEL: &str = "__name__";
pub const TYPE_LABEL: &str = "__type__";
pub const HASH_LABEL: &str = "__hash__";
pub const VALUE_LABEL: &str = "value";
pub const VALUE_LABEL_ALIAS: &str = "__value__";
pub const BUCKET_LABEL: &str = "le";
pub const QUANTILE_LABEL: &str = "quantile";
pub const METADATA_LABEL: &str = "prom_metadata"; // for schema metadata key
pub const EXEMPLARS_LABEL: &str = "exemplars";
/// Prometheus' staleness-marker NaN; an ordinary NaN is not stale.
pub const STALE_NAN_BITS: u64 = 0x7ff0_0000_0000_0002;
/// Exemplars live in a stream of their own next to the metric, never in its sample rows.
pub const EXEMPLARS_STREAM_SUFFIX: &str = "_exemplars";
/// The stream a histogram's buckets degrade into; `le` on it is what marks a histogram family.
pub const BUCKET_STREAM_SUFFIX: &str = "_bucket";
/// The streams that hold a histogram's rows; none are written under its plain name.
pub const CLASSIC_HISTOGRAM_SUFFIXES: [&str; 3] = [BUCKET_STREAM_SUFFIX, "_count", "_sum"];

/// Columns that metrics ingestion may exclude when deriving [`HASH_LABEL`].
///
/// Values in these columns are therefore not guaranteed to be stable within a
/// contiguous hash run. Consumers such as the metrics sidecar index must not
/// use them to prune a run from a query; the final PromQL filter can still
/// evaluate them against the data rows.
pub const METRICS_HASH_EXCLUDED_LABELS: &[&str] = &[
    VALUE_LABEL,
    HASH_LABEL,
    EXEMPLARS_LABEL,
    // OTLP per-point metadata, not dimensions: a restart moves start_time and forks the series
    "start_time",
    "flag",
    "is_monotonic",
    "trace_id",
    "span_id",
    crate::TIMESTAMP_COL_NAME,
    crate::INDEX_FIELD_NAME_FOR_ALL,
];

/// Hashed labels a metric cannot lose: its name, and the ones a distribution's series hang on.
pub const METRICS_STRUCTURAL_LABELS: &[&str] = &[NAME_LABEL, BUCKET_LABEL, QUANTILE_LABEL];

/// Keep the sample column separate from a label named `value`.
/// Escape alias-shaped user labels with one more underscore to keep the mapping reversible.
pub fn metric_label_storage_name(name: Cow<'_, str>) -> Cow<'_, str> {
    if name == VALUE_LABEL {
        Cow::Borrowed(VALUE_LABEL_ALIAS)
    } else if value_label_alias(name.as_ref()) {
        Cow::Owned(format!("_{name}"))
    } else {
        name
    }
}

pub fn metric_label_logical_name(name: &str) -> &str {
    if name == VALUE_LABEL_ALIAS {
        VALUE_LABEL
    } else if value_label_alias(name) {
        &name[1..]
    } else {
        name
    }
}

/// The stream that holds `metric`'s exemplars.
pub fn exemplars_stream_name(metric: &str) -> String {
    format!("{metric}{EXEMPLARS_STREAM_SUFFIX}")
}

/// The histogram family a bucket stream name belongs to; the caller supplies the `le` evidence.
pub fn histogram_family(bucket_stream: &str) -> Option<&str> {
    bucket_stream
        .strip_suffix(BUCKET_STREAM_SUFFIX)
        .filter(|family| !family.is_empty())
}

#[inline]
pub fn is_metrics_hash_excluded_label(name: &str) -> bool {
    METRICS_HASH_EXCLUDED_LABELS.contains(&name)
}

/// Whether `value` is the Prometheus staleness marker; any other NaN is not one.
#[inline]
pub fn is_stale_marker(value: f64) -> bool {
    value.to_bits() == STALE_NAN_BITS
}

pub fn get_metadata_from_schema(schema: &Schema) -> Option<Metadata> {
    let metadata = schema.metadata.get(METADATA_LABEL)?;
    let mut metadata: Metadata = match crate::utils::json::from_str(metadata) {
        Ok(metadata) => metadata,
        Err(e) => {
            log::warn!("failed to parse {METADATA_LABEL} from schema: {e}, input: {metadata}");
            return None;
        }
    };

    // Historical schemas can contain a JSON-quoted family name. Parse it as a JSON string when
    // possible, otherwise preserve the already-clean value.
    let family_name = metadata.metric_family_name.trim();
    metadata.metric_family_name = crate::utils::json::from_str::<String>(family_name)
        .unwrap_or_else(|_| family_name.to_string());

    Some(metadata)
}

#[derive(Debug, Clone, Serialize)]
pub struct Metric<'a> {
    #[serde(flatten)]
    pub labels: &'a crate::FxIndexMap<String, String>,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Eq, PartialEq, Deserialize)]
pub struct ClusterLeader {
    pub name: String,
    pub last_received: i64,
    #[serde(default)]
    pub updated_by: String, // instance id of ingestor
}

impl MemorySize for ClusterLeader {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<ClusterLeader>() + self.name.mem_size() + self.updated_by.mem_size()
    }
}

// cf. https://github.com/prometheus/prometheus/blob/f5fcaa3872ce03808567fabc56afc9cf61c732cb/model/textparse/interface.go#L106-L119
#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize, Display, ToSchema)]
#[strum(serialize_all = "lowercase")]
pub enum MetricType {
    Unknown,
    Counter,
    Gauge,
    Histogram,
    GaugeHistogram,
    ExponentialHistogram,
    Summary,
    Info,
    StateSet,
    #[serde(rename = "")]
    Empty,
}

impl MetricType {
    /// Whether the metric's rows go to suffixed streams, so its plain name may never get a stream.
    pub fn is_family(self) -> bool {
        matches!(
            self,
            Self::Histogram | Self::GaugeHistogram | Self::ExponentialHistogram | Self::Summary
        )
    }
}

impl From<prometheus_rpc::metric_metadata::MetricType> for MetricType {
    fn from(mt: prometheus_rpc::metric_metadata::MetricType) -> Self {
        use prometheus_rpc::metric_metadata::MetricType as ProtoMetricType;

        match mt {
            ProtoMetricType::Unknown => Self::Unknown,
            ProtoMetricType::Counter => Self::Counter,
            ProtoMetricType::Gauge => Self::Gauge,
            ProtoMetricType::Histogram => Self::Histogram,
            ProtoMetricType::Gaugehistogram => Self::GaugeHistogram,
            ProtoMetricType::Summary => Self::Summary,
            ProtoMetricType::Info => Self::Info,
            ProtoMetricType::Stateset => Self::StateSet,
        }
    }
}

impl From<&str> for MetricType {
    fn from(mt: &str) -> Self {
        match mt.to_lowercase().as_str() {
            "counter" => Self::Counter,
            "gauge" => Self::Gauge,
            "histogram" => Self::Histogram,
            "gaugehistogram" => Self::GaugeHistogram,
            "exponentialhistogram" => Self::ExponentialHistogram,
            "summary" => Self::Summary,
            "info" => Self::Info,
            "stateset" => Self::StateSet,
            _ => Self::Unknown,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Metadata {
    pub metric_type: MetricType,
    pub metric_family_name: String,
    pub help: String,
    pub unit: String,
}

impl Metadata {
    pub fn new(name: &str) -> Self {
        Self {
            metric_type: MetricType::Unknown,
            metric_family_name: name.to_string(),
            help: String::new(),
            unit: String::new(),
        }
    }

    /// Whether this is the metadata of the family `stream` is a suffixed member of, not its own.
    pub fn is_family_of(&self, stream: &str) -> bool {
        CLASSIC_HISTOGRAM_SUFFIXES
            .iter()
            .any(|suffix| stream.strip_suffix(suffix) == Some(self.metric_family_name.as_str()))
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Success,
    Error,
}

/// Instant query.
#[derive(Debug, Deserialize, ToSchema)]
pub struct RequestQuery {
    /// PromQL expression.
    pub query: Option<String>,
    /// Evaluation timestamp. Defaults to current server time.
    pub time: Option<String>,
    /// Evaluation timeout.
    pub timeout: Option<String>,
    #[serde(flatten)]
    #[schema(ignore)]
    pub search_event_context: SearchEventContext,
}

/// Range query.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct RequestRangeQuery {
    /// PromQL expression.
    pub query: Option<String>,
    /// Start timestamp, inclusive.
    pub start: Option<String>,
    /// End timestamp, inclusive.
    pub end: Option<String>,
    /// Query resolution step width in `duration` format or float number of
    /// seconds.
    pub step: Option<String>,
    /// Evaluation timeout.
    pub timeout: Option<String>,
    /// Use cache.
    pub use_cache: Option<bool>,
    /// Use streaming output.
    pub use_streaming: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[schema(value_type = Option<String>)]
    pub search_type: Option<SearchEventType>,
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_string_or_vec"
    )]
    #[schema(value_type = Option<String>)]
    pub regions: Vec<String>, // default query all regions, local: only query local region clusters
    #[serde(
        default,
        skip_serializing_if = "Vec::is_empty",
        deserialize_with = "deserialize_string_or_vec"
    )]
    #[schema(value_type = Option<String>)]
    pub clusters: Vec<String>, // default query all clusters, local: only query local cluster
    #[serde(flatten)]
    #[schema(ignore)]
    pub search_event_context: SearchEventContext,
}

#[derive(Debug, Deserialize)]
pub struct RequestMetadata {
    /// Maximum number of metrics to return.
    pub limit: Option<usize>,
    /// A metric name to filter metadata for. All metric metadata is retrieved
    /// if left empty.
    pub metric: Option<String>,
}

// key - metric name
pub type ResponseMetadata = HashMap<String, Vec<MetadataObject>>;

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct MetadataObject {
    #[serde(rename = "type")]
    typ: String, // counter, gauge, histogram, summary
    help: String,
    unit: String,
}

impl From<Metadata> for MetadataObject {
    fn from(md: Metadata) -> Self {
        Self {
            typ: md.metric_type.to_string(),
            help: md.help,
            unit: md.unit,
        }
    }
}

/// Request a list of time series that match a certain label set.
#[derive(Debug, Deserialize, ToSchema)]
pub struct RequestSeries {
    /// Series selector argument that selects the series to return.
    ///
    /// NOTE: Prometheus API allows passing multiple `match[]` arguments,
    /// but we only supports a single one.
    #[serde(rename = "match[]")]
    pub matcher: Option<String>,
    /// Start timestamp.
    pub start: Option<String>,
    /// End timestamp.
    pub end: Option<String>,
}

/// Request a list of label names.
#[derive(Debug, Deserialize, ToSchema)]
pub struct RequestLabels {
    /// Series selector argument that selects the series from which to read
    /// the label names.
    ///
    /// NOTE: Prometheus API allows passing any number of `match[]` arguments,
    /// but we requires that exactly one is passed.
    #[serde(rename = "match[]")]
    pub matcher: Option<String>,
    /// Start timestamp.
    pub start: Option<String>,
    /// End timestamp.
    pub end: Option<String>,
}

/// Request a list of label values for a provided label name.
#[derive(Debug, Deserialize)]
pub struct RequestLabelValues {
    /// Series selector argument that selects the series from which to read
    /// the label values.
    ///
    /// NOTE: Prometheus API allows passing any number of `match[]` arguments,
    /// but we requires that exactly one is passed.
    #[serde(rename = "match[]")]
    pub matcher: Option<String>,
    /// Start timestamp.
    pub start: Option<String>,
    /// End timestamp.
    pub end: Option<String>,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct RequestFormatQuery {
    pub query: String,
}

/// The PromQL query to parse into a syntax tree.
#[derive(Debug, Deserialize, ToSchema)]
pub struct RequestParseTree {
    pub query: String,
}

/// Only functions that give the same result when re-applied to their own output: a downsampled
/// hour is merged again on a job retry or late data, so `avg` and `count` are not offered.
#[derive(Debug, Clone, Eq, PartialEq)]
pub enum Function {
    Sum,
    Min,
    Max,
    Last,
    First,
}

impl std::str::FromStr for Function {
    type Err = anyhow::Error;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.to_lowercase().as_str() {
            "sum" => Ok(Self::Sum),
            "min" => Ok(Self::Min),
            "max" => Ok(Self::Max),
            "last" => Ok(Self::Last),
            "first" => Ok(Self::First),
            _ => Err(anyhow::anyhow!(
                "invalid downsampling function: {s}, supported: sum, min, max, last, first"
            )),
        }
    }
}

impl Function {
    pub fn fun(&self) -> String {
        match self {
            Function::Sum => "sum".to_string(),
            Function::Min => "min".to_string(),
            Function::Max => "max".to_string(),
            Function::Last => "last_value".to_string(),
            Function::First => "first_value".to_string(),
        }
    }
}

// s -> second
// m -> minute
// h -> hour
// d -> day
#[derive(Debug, Clone)]
pub struct DownsamplingRule {
    pub rule: Option<Regex>,
    pub function: Function,
    pub offset: i64, // seconds
    pub step: i64,   // seconds
}

impl DownsamplingRule {
    pub fn is_match(&self, stream_name: &str) -> bool {
        if let Some(reg) = &self.rule {
            reg.is_match(stream_name)
        } else {
            true
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryResult {
    pub result_type: String, // vector, matrix, scalar, string
    pub result: value::Value,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ApiFuncResponse<T: Serialize> {
    Success {
        data: T,
        /// Prometheus API: non-empty when the result may be incomplete.
        #[serde(skip_serializing_if = "Vec::is_empty")]
        warnings: Vec<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
    },
    Error {
        #[serde(rename = "errorType")]
        error_type: ApiErrorType,
        error: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        trace_id: Option<String>,
    },
}

impl<T: Serialize> ApiFuncResponse<T> {
    pub fn ok(data: T, trace_id: Option<String>) -> Self {
        Self::ok_with_warnings(data, vec![], trace_id)
    }

    pub fn ok_with_warnings(data: T, warnings: Vec<String>, trace_id: Option<String>) -> Self {
        ApiFuncResponse::Success {
            data,
            warnings,
            trace_id,
        }
    }

    pub fn err_bad_data(error: impl ToString, trace_id: Option<String>) -> Self {
        ApiFuncResponse::Error {
            error_type: ApiErrorType::BadData,
            error: error.to_string(),
            trace_id,
        }
    }

    pub fn err_internal(error: impl ToString, trace_id: Option<String>) -> Self {
        ApiFuncResponse::Error {
            error_type: ApiErrorType::Internal,
            error: error.to_string(),
            trace_id,
        }
    }
}

// cf. https://github.com/prometheus/prometheus/blob/5c5fa5c319fca713506fa144ec6768fddf00d466/web/api/v1/api.go#L73-L82
#[derive(Debug, Clone, Copy, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ApiErrorType {
    Timeout,
    Cancelled,
    Exec,
    BadData,
    Internal,
    Unavailable,
    NotFound,
}

fn value_label_alias(name: &str) -> bool {
    name.strip_suffix("value__")
        .is_some_and(|prefix| prefix.len() >= 2 && prefix.bytes().all(|b| b == b'_'))
}

#[cfg(test)]
mod tests {
    use expect_test::expect;

    use super::*;

    #[test]
    fn value_label_mapping_round_trips() {
        for (logical, physical) in [
            ("value", "__value__"),
            ("__value__", "___value__"),
            ("___value__", "____value__"),
            ("instance", "instance"),
            ("value__", "value__"),
            ("__name__", "__name__"),
        ] {
            assert_eq!(metric_label_storage_name(Cow::Borrowed(logical)), physical);
            assert_eq!(metric_label_logical_name(physical), logical);
        }
    }

    #[test]
    fn test_histogram_family_is_named_by_its_bucket_stream_only() {
        assert_eq!(
            exemplars_stream_name("http_requests_total"),
            "http_requests_total_exemplars"
        );
        assert_eq!(histogram_family("rpc_latency_bucket"), Some("rpc_latency"));
        // count and sum names are not evidence of a family; neither is a bare suffix
        for name in [
            "rpc_latency_count",
            "rpc_latency_sum",
            "_bucket",
            "queue_count",
        ] {
            assert_eq!(histogram_family(name), None, "{name}");
        }
    }

    #[test]
    fn test_metric_type_display() {
        assert_eq!(MetricType::Counter.to_string(), "counter");
        assert_eq!(MetricType::Gauge.to_string(), "gauge");
        assert_eq!(MetricType::Histogram.to_string(), "histogram");
        assert_eq!(MetricType::GaugeHistogram.to_string(), "gaugehistogram");
        assert_eq!(MetricType::Summary.to_string(), "summary");
        assert_eq!(MetricType::Info.to_string(), "info");
        assert_eq!(MetricType::StateSet.to_string(), "stateset");
        assert_eq!(format!("{}", MetricType::Unknown), "unknown");
        assert_eq!(MetricType::Unknown.to_string(), "unknown");
    }

    #[test]
    fn test_deserialize_string_or_vec() {
        // Test with comma-separated string
        let json = r#"{"regions": "region1,region2,region3", "clusters": "cluster1"}"#;
        let result: RequestRangeQuery = serde_json::from_str(json).unwrap();
        assert_eq!(result.regions, vec!["region1", "region2", "region3"]);
        assert_eq!(result.clusters, vec!["cluster1"]);

        // Test with array
        let json = r#"{"regions": ["region1", "region2"], "clusters": ["cluster1", "cluster2"]}"#;
        let result: RequestRangeQuery = serde_json::from_str(json).unwrap();
        assert_eq!(result.regions, vec!["region1", "region2"]);
        assert_eq!(result.clusters, vec!["cluster1", "cluster2"]);

        // Test with empty string
        let json = r#"{"regions": "", "clusters": []}"#;
        let result: RequestRangeQuery = serde_json::from_str(json).unwrap();
        assert!(result.regions.is_empty());
        assert!(result.clusters.is_empty());

        // Test with default (missing fields)
        let json = r#"{}"#;
        let result: RequestRangeQuery = serde_json::from_str(json).unwrap();
        assert!(result.regions.is_empty());
        assert!(result.clusters.is_empty());
    }

    #[test]
    fn test_api_func_response_serialize() {
        let ok = ApiFuncResponse::ok("hello".to_owned(), None);
        assert_eq!(
            serde_json::to_string(&ok).unwrap(),
            r#"{"status":"success","data":"hello"}"#
        );

        let err = ApiFuncResponse::<()>::err_internal("something went wrong".to_owned(), None);
        assert_eq!(
            serde_json::to_string(&err).unwrap(),
            r#"{"status":"error","errorType":"internal","error":"something went wrong"}"#
        );

        let err = ApiFuncResponse::<()>::err_bad_data(
            r#"invalid parameter \"start\": Invalid time value for 'start': cannot parse \"foobar\" to a valid timestamp"#,
            None,
        );
        expect![[r#"
            {
              "status": "error",
              "errorType": "bad_data",
              "error": "invalid parameter \\\"start\\\": Invalid time value for 'start': cannot parse \\\"foobar\\\" to a valid timestamp"
            }"#
        ]].assert_eq(&serde_json::to_string_pretty(&err).unwrap());
    }

    #[test]
    fn test_metric_type_from_str() {
        assert_eq!(MetricType::from("counter"), MetricType::Counter);
        assert_eq!(MetricType::from("COUNTER"), MetricType::Counter);
        assert_eq!(MetricType::from("gauge"), MetricType::Gauge);
        assert_eq!(MetricType::from("histogram"), MetricType::Histogram);
        assert_eq!(
            MetricType::from("gaugehistogram"),
            MetricType::GaugeHistogram
        );
        assert_eq!(
            MetricType::from("exponentialhistogram"),
            MetricType::ExponentialHistogram
        );
        assert_eq!(MetricType::from("summary"), MetricType::Summary);
        assert_eq!(MetricType::from("info"), MetricType::Info);
        assert_eq!(MetricType::from("stateset"), MetricType::StateSet);
        // unknown input → Unknown
        assert_eq!(MetricType::from("unknown"), MetricType::Unknown);
        assert_eq!(MetricType::from("bogus"), MetricType::Unknown);
        assert_eq!(MetricType::from(""), MetricType::Unknown);
    }

    #[test]
    fn test_metadata_new() {
        let md = Metadata::new("http_requests_total");
        assert_eq!(md.metric_family_name, "http_requests_total");
        assert_eq!(md.metric_type, MetricType::Unknown);
        assert!(md.help.is_empty());
        assert!(md.unit.is_empty());
    }

    #[test]
    fn test_metadata_object_from_metadata() {
        let md = Metadata {
            metric_type: MetricType::Counter,
            metric_family_name: "req_total".to_string(),
            help: "Total requests".to_string(),
            unit: "requests".to_string(),
        };
        let obj = MetadataObject::from(md);
        let json = serde_json::to_value(&obj).unwrap();
        assert_eq!(json["type"], "counter");
        assert_eq!(json["help"], "Total requests");
        assert_eq!(json["unit"], "requests");
    }

    #[test]
    fn test_function_from_str() {
        assert_eq!("SUM".parse::<Function>().unwrap(), Function::Sum);
        assert_eq!("min".parse::<Function>().unwrap(), Function::Min);
        assert_eq!("max".parse::<Function>().unwrap(), Function::Max);
        assert_eq!("last".parse::<Function>().unwrap(), Function::Last);
        assert_eq!("first".parse::<Function>().unwrap(), Function::First);
    }

    #[test]
    fn test_function_from_str_rejects_non_reapplicable() {
        for name in ["avg", "count", "median"] {
            let err = name.parse::<Function>().unwrap_err().to_string();
            assert!(err.contains("invalid downsampling function"), "{err}");
        }
    }

    #[test]
    fn test_function_fun() {
        assert_eq!(Function::Sum.fun(), "sum");
        assert_eq!(Function::Min.fun(), "min");
        assert_eq!(Function::Max.fun(), "max");
        assert_eq!(Function::Last.fun(), "last_value");
        assert_eq!(Function::First.fun(), "first_value");
    }

    #[test]
    fn test_downsampling_rule_is_match() {
        use regex::Regex;

        let rule_with_regex = DownsamplingRule {
            rule: Some(Regex::new("^http_").unwrap()),
            function: Function::Max,
            offset: 0,
            step: 60,
        };
        assert!(rule_with_regex.is_match("http_requests_total"));
        assert!(!rule_with_regex.is_match("grpc_requests_total"));

        // no rule → always matches
        let rule_no_regex = DownsamplingRule {
            rule: None,
            function: Function::Sum,
            offset: 0,
            step: 60,
        };
        assert!(rule_no_regex.is_match("anything"));
        assert!(rule_no_regex.is_match(""));
    }

    #[test]
    fn test_metric_type_display_exponential_histogram() {
        assert_eq!(
            MetricType::ExponentialHistogram.to_string(),
            "exponentialhistogram"
        );
    }

    #[test]
    fn test_api_error_type_serde_all_variants() {
        let cases = [
            (ApiErrorType::Timeout, "\"timeout\""),
            (ApiErrorType::Cancelled, "\"cancelled\""),
            (ApiErrorType::Exec, "\"exec\""),
            (ApiErrorType::BadData, "\"bad_data\""),
            (ApiErrorType::Internal, "\"internal\""),
            (ApiErrorType::Unavailable, "\"unavailable\""),
            (ApiErrorType::NotFound, "\"not_found\""),
        ];
        for (variant, expected) in cases {
            let s = serde_json::to_string(&variant).unwrap();
            assert_eq!(s, expected);
        }
    }

    #[test]
    fn test_api_func_response_with_trace_id() {
        let ok = ApiFuncResponse::ok("data".to_owned(), Some("trace-abc".to_string()));
        let json = serde_json::to_string(&ok).unwrap();
        assert!(json.contains("trace-abc"));
        assert!(json.contains("\"status\":\"success\""));

        let err = ApiFuncResponse::<()>::err_internal("fail", Some("trace-xyz".to_string()));
        let json2 = serde_json::to_string(&err).unwrap();
        assert!(json2.contains("trace-xyz"));
    }

    #[test]
    fn test_api_func_response_with_warnings() {
        let ok = ApiFuncResponse::ok_with_warnings(1, vec!["node down".to_string()], None);
        assert_eq!(
            serde_json::to_string(&ok).unwrap(),
            r#"{"status":"success","data":1,"warnings":["node down"]}"#
        );
    }

    #[test]
    fn test_metric_type_empty_serde() {
        let s = serde_json::to_string(&MetricType::Empty).unwrap();
        assert_eq!(s, "\"\"");
        let back: MetricType = serde_json::from_str(&s).unwrap();
        assert_eq!(back, MetricType::Empty);
    }

    #[test]
    fn test_metric_type_empty_display() {
        assert_eq!(MetricType::Empty.to_string(), "empty");
    }

    #[test]
    fn test_metric_type_all_variants_serde_roundtrip() {
        let variants = [
            MetricType::Unknown,
            MetricType::Counter,
            MetricType::Gauge,
            MetricType::Histogram,
            MetricType::GaugeHistogram,
            MetricType::ExponentialHistogram,
            MetricType::Summary,
            MetricType::Info,
            MetricType::StateSet,
        ];
        for variant in variants {
            let s = serde_json::to_string(&variant).unwrap();
            let back: MetricType = serde_json::from_str(&s).unwrap();
            assert_eq!(back, variant);
        }
    }

    #[test]
    fn test_status_serde() {
        let s = serde_json::to_string(&Status::Success).unwrap();
        assert_eq!(s, "\"success\"");
        let e = serde_json::to_string(&Status::Error).unwrap();
        assert_eq!(e, "\"error\"");
    }

    #[test]
    fn test_downsampling_rule_default() {
        let rule = DownsamplingRule {
            rule: None,
            function: Function::Max,
            offset: 0,
            step: 0,
        };
        assert!(rule.rule.is_none());
        assert_eq!(rule.function, Function::Max);
    }

    #[test]
    fn test_request_range_query_skip_fields_absent_when_empty() {
        let q = RequestRangeQuery {
            query: None,
            start: None,
            end: None,
            step: None,
            timeout: None,
            use_cache: None,
            use_streaming: None,
            search_type: None,
            regions: vec![],
            clusters: vec![],
            search_event_context: Default::default(),
        };
        let json = serde_json::to_value(&q).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("search_type"));
        assert!(!obj.contains_key("regions"));
        assert!(!obj.contains_key("clusters"));
    }

    #[test]
    fn test_request_range_query_skip_fields_present_when_set() {
        let q = RequestRangeQuery {
            query: None,
            start: None,
            end: None,
            step: None,
            timeout: None,
            use_cache: None,
            use_streaming: None,
            search_type: Some(SearchEventType::UI),
            regions: vec!["us-east".to_string()],
            clusters: vec!["c1".to_string()],
            search_event_context: Default::default(),
        };
        let json = serde_json::to_value(&q).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("search_type"));
        assert!(obj.contains_key("regions"));
        assert!(obj.contains_key("clusters"));
    }
}
