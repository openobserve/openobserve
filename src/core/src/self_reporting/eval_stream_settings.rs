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

//! Settings of the LLM-evaluation streams whose readers look up one run at a time.

use anyhow::Result;
use config::{
    meta::stream::{StreamSettings, StreamType},
    utils::time::now_micros,
};

/// Indexes `field` and lets the compactor merge small days into one file, unless the stream says
/// otherwise.
pub(super) async fn ensure_run_lookup_settings(
    org_id: &str,
    stream_name: &str,
    stream_type: StreamType,
    field: &str,
) -> Result<()> {
    let mut settings = infra::schema::get_settings(org_id, stream_name, stream_type)
        .await
        .map(|settings| (*settings).clone())
        .unwrap_or_default();
    let indexed = add_index_field(&mut settings, field, now_micros());
    let dynamic = enable_dynamic_partition(stream_type, &mut settings);
    if indexed || dynamic {
        schema::save_stream_settings(org_id, stream_name, stream_type, settings).await?;
    }
    Ok(())
}

fn add_index_field(settings: &mut StreamSettings, field: &str, now: i64) -> bool {
    if settings.index_fields.iter().any(|indexed| indexed == field) {
        return false;
    }
    settings.index_fields.push(field.to_string());
    settings
        .index_fields_updated_at
        .insert(field.to_string(), now);
    true
}

/// Turns the partition classifier on for a stream that made no partition choice of its own.
fn enable_dynamic_partition(stream_type: StreamType, settings: &mut StreamSettings) -> bool {
    let level = &settings.partition_time_level;
    // A switch or a level someone set is theirs; an env that already enables it needs no copy.
    if level.dynamic.is_some()
        || !level.changes.is_empty()
        || infra::schema::get_stream_setting_dynamic_partition(stream_type, None)
    {
        return false;
    }
    settings.partition_time_level.dynamic = Some(true);
    true
}

#[cfg(test)]
mod tests {
    use config::meta::stream::{PartitionTimeLevel, PartitionTimeLevelChange};

    use super::*;

    #[test]
    fn an_index_field_is_added_once_with_its_update_time() {
        let mut settings = StreamSettings::default();

        assert!(add_index_field(&mut settings, "experiment_id", 123));
        assert!(!add_index_field(&mut settings, "experiment_id", 456));
        assert_eq!(settings.index_fields, vec!["experiment_id"]);
        assert_eq!(
            settings.index_fields_updated_at.get("experiment_id"),
            Some(&123)
        );
    }

    #[test]
    fn the_classifier_is_turned_on_only_where_nobody_chose_a_partition_level() {
        let mut untouched = StreamSettings::default();
        assert!(enable_dynamic_partition(StreamType::Traces, &mut untouched));
        assert_eq!(untouched.partition_time_level.dynamic, Some(true));
        assert!(!enable_dynamic_partition(
            StreamType::Traces,
            &mut untouched
        ));

        let mut switched_off = StreamSettings::default();
        switched_off.partition_time_level.dynamic = Some(false);
        assert!(!enable_dynamic_partition(
            StreamType::Logs,
            &mut switched_off
        ));
        assert_eq!(switched_off.partition_time_level.dynamic, Some(false));

        let mut pinned_hourly = StreamSettings::default();
        pinned_hourly
            .partition_time_level
            .changes
            .push(PartitionTimeLevelChange {
                since: 0,
                level: PartitionTimeLevel::Hourly,
            });
        assert!(!enable_dynamic_partition(
            StreamType::Logs,
            &mut pinned_hourly
        ));
        assert_eq!(pinned_hourly.partition_time_level.dynamic, None);
    }
}
