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

use std::sync::Arc;

use config::{
    meta::stream::{FileKey, StreamParams, StreamPartition, StreamType},
    utils::schema::filter_source_by_partition_key,
};
use hashbrown::HashMap;

/// match a source is a valid file or not
#[allow(clippy::too_many_arguments)]
pub async fn match_file(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: Option<(i64, i64)>,
    source: &FileKey,
    partition_keys: &[StreamPartition],
    equal_items: &[(String, String)],
) -> bool {
    // fast path
    if partition_keys.is_empty()
        || !source.key.contains('=')
        || stream_type == StreamType::EnrichmentTables
    {
        return true;
    }

    // slow path
    let mut filters = generate_filter_from_equal_items(equal_items);
    let partition_keys: HashMap<&String, &StreamPartition> =
        partition_keys.iter().map(|v| (&v.field, v)).collect();
    for (key, value) in filters.iter_mut() {
        if let Some(partition_key) = partition_keys.get(key) {
            for val in value.iter_mut() {
                *val = partition_key.get_partition_value(val);
            }
        }
    }
    match_source(
        Arc::new(StreamParams::new(org_id, stream_name, stream_type)),
        time_range,
        &filters,
        source,
    )
    .await
}

/// before [("a", "3"), ("b", "5"), ("a", "4"), ("b", "6")]
/// after [("a", ["3", "4"]), ("b", ["5", "6"])]
pub fn generate_filter_from_equal_items(
    equal_items: &[(String, String)],
) -> Vec<(String, Vec<String>)> {
    let mut filters: HashMap<String, Vec<String>> = HashMap::new();
    for (field, value) in equal_items {
        filters
            .entry(field.to_string())
            .or_default()
            .push(value.to_string());
    }
    filters.into_iter().collect()
}

/// match a source is a valid file or not
pub async fn match_source(
    stream: Arc<StreamParams>,
    time_range: Option<(i64, i64)>,
    filters: &[(String, Vec<String>)],
    source: &FileKey,
) -> bool {
    // match org_id & table
    if !source.key.starts_with(
        format!(
            "files/{}/{}/{}/",
            stream.org_id, stream.stream_type, stream.stream_name
        )
        .as_str(),
    ) {
        return false;
    }

    // check partition key
    if !filter_source_by_partition_key(&source.key, filters) {
        return false;
    }

    // check time range
    if source.meta.min_ts == 0 || source.meta.max_ts == 0 {
        return true;
    }
    log::trace!(
        "time range: {:?}, file time: {}-{}, {}",
        time_range,
        source.meta.min_ts,
        source.meta.max_ts,
        source.key
    );

    // match partition clause
    if let Some((time_min, time_max)) = time_range {
        if time_min > 0 && time_min > source.meta.max_ts {
            return false;
        }
        if time_max > 0 && time_max < source.meta.min_ts {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_generate_filter_from_equal_items_empty() {
        let result = generate_filter_from_equal_items(&[]);
        assert!(result.is_empty());
    }

    #[test]
    fn test_generate_filter_from_equal_items_single_pair() {
        let items = vec![("field1".to_string(), "val1".to_string())];
        let result = generate_filter_from_equal_items(&items);
        assert_eq!(result.len(), 1);
        let (field, values) = &result[0];
        assert_eq!(field, "field1");
        assert_eq!(values, &["val1"]);
    }

    #[test]
    fn test_generate_filter_from_equal_items_groups_by_field() {
        let items = vec![
            ("a".to_string(), "3".to_string()),
            ("b".to_string(), "5".to_string()),
            ("a".to_string(), "4".to_string()),
            ("b".to_string(), "6".to_string()),
        ];
        let mut result = generate_filter_from_equal_items(&items);
        result.sort_by(|x, y| x.0.cmp(&y.0));
        assert_eq!(result.len(), 2);
        let (_, a_vals) = result.iter().find(|(f, _)| f == "a").unwrap();
        let mut a_vals = a_vals.clone();
        a_vals.sort();
        assert_eq!(a_vals, vec!["3", "4"]);
        let (_, b_vals) = result.iter().find(|(f, _)| f == "b").unwrap();
        let mut b_vals = b_vals.clone();
        b_vals.sort();
        assert_eq!(b_vals, vec!["5", "6"]);
    }

    #[test]
    fn test_generate_filter_from_equal_items_single_field_multiple_values() {
        let items = vec![
            ("status".to_string(), "200".to_string()),
            ("status".to_string(), "404".to_string()),
            ("status".to_string(), "500".to_string()),
        ];
        let result = generate_filter_from_equal_items(&items);
        assert_eq!(result.len(), 1);
        let (_, values) = &result[0];
        let mut v = values.clone();
        v.sort();
        assert_eq!(v, vec!["200", "404", "500"]);
    }
}
