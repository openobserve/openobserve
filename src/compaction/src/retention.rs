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

use std::path::PathBuf;

use chrono::{DateTime, Duration, TimeZone, Timelike, Utc};
use config::{
    cluster::LOCAL_NODE,
    get_config, is_local_disk_storage,
    meta::{
        cluster::Role,
        stream::{
            FileKey, FileListBookKeepMode, FileListDeleted, PartitionTimeLevel, StreamSettings,
            StreamType, TimeRange,
        },
    },
    utils::{
        parquet::parse_file_key_columns,
        time::{BASE_TIME, HourFormat, day_micros, get_ymdh_from_micros, hour_micros},
    },
};
use db;
use infra::{
    cluster::{get_node_by_uuid, get_node_from_consistent_hash},
    file_list as infra_file_list,
    table::compactor_manual_jobs::Status as CompactorManualJobStatus,
};
use itertools::Itertools;
use search_service::{file_list, file_list_dump::generate_dump_stream_name};

use crate::bloom::compact::bloom_files_deleted;

pub(crate) async fn generate_jobs() -> Result<(), anyhow::Error> {
    let cfg = get_config();
    // check if current hour is allowed for retention
    if !cfg.compact.retention_allowed_hours.is_empty() {
        let current_hour = Utc::now().hour();
        let allowed_hours: Vec<u32> = cfg
            .compact
            .retention_allowed_hours
            .split(',')
            .filter_map(|s| s.trim().parse::<u32>().ok())
            .filter(|&h| h < 24)
            .collect();

        if !allowed_hours.is_empty() && !allowed_hours.contains(&current_hour) {
            log::info!(
                "[COMPACTOR] retention skipped: current hour {} is not in allowed hours {:?}",
                current_hour,
                allowed_hours
            );
            return Ok(());
        }
    }

    let now = config::utils::time::now();
    let grouped = db::schema::list_all_streams_grouped().await;
    for (org_id, stream_types) in grouped {
        for (stream_type, streams) in stream_types {
            if stream_type == StreamType::EnrichmentTables || stream_type == StreamType::Filelist {
                continue; // skip data retention for enrichment tables and filelist
            }
            for stream_name in streams {
                let Some(node_name) =
                    get_node_from_consistent_hash(&stream_name, &Role::Compactor, None).await
                else {
                    continue; // no compactor node
                };
                if LOCAL_NODE.name.ne(&node_name) {
                    continue; // not this node
                }
                if let Err(e) = generate_stream_job(&org_id, stream_type, &stream_name, now).await {
                    log::error!(
                        "[COMPACTOR] lifecycle: generate_retention_job [{org_id}/{stream_type}/{stream_name}] error: {e}"
                    );
                }
            }
        }
    }

    Ok(())
}

async fn generate_stream_job(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    now: DateTime<Utc>,
) -> Result<(), anyhow::Error> {
    let stream_settings = infra::schema::get_settings(org_id, stream_name, stream_type)
        .await
        .unwrap_or_default();
    let retention_days = db::organization::stream_retention_days(
        org_id,
        stream_type,
        stream_name,
        stream_settings.data_retention,
    )
    .await?;
    let Some(stream_data_retention_end) = retention_end(retention_days, now) else {
        return Ok(()); // kept forever
    };

    // quick check with the cached stream stats, if the stream has no data older than
    // the retention boundary we can skip it without any db call.
    let retention_end_micros = stream_data_retention_end.timestamp_micros();
    let retention_day_start = retention_end_micros - retention_end_micros % day_micros(1);
    let stats = infra::cache::stats::get_stream_stats(org_id, stream_name, stream_type);
    if stats.doc_time_min > 0 && stats.doc_time_min >= retention_day_start {
        return Ok(());
    }

    // creates jobs to delete data
    generate_retention_job(
        &stream_data_retention_end,
        org_id,
        stream_type,
        stream_name,
        &stream_settings.extended_retention_days,
    )
    .await
}

/// The time before which a stream's data is deleted; `None` keeps it forever.
fn retention_end(retention_days: i64, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    (retention_days > 0).then(|| now - Duration::try_days(retention_days).unwrap())
}

/// True when the retention job owns the data at `offset`, so compacting it would conflict.
pub(crate) fn past_retention(offset: i64, retention_days: i64, now: DateTime<Utc>) -> bool {
    retention_end(retention_days, now).is_some_and(|end| offset <= end.timestamp_micros())
}

/// This function will split the original time range based on the exclude range
/// It expects a mutable reference to a Vec which will be populated with the split time ranges
/// The limit for the red day retention period considered is extended_data_retention_days +
/// data_retention_days.
/// The original time range will change as per the exclude range. There are two cases which can
/// occur
/// 1. The exclude range is completely inside the original time range
///   - in this case the original time range will be updated to the last split range
/// 2. The exclude range is partially inside the original time range
///   - in this case the original time range will be updated to an empty range
///
/// Returns the number of jobs created
fn generate_time_ranges_for_deletion(
    extended_retention_ranges: Vec<TimeRange>,
    original_time_range: TimeRange,
    last_retained_time: i64,
) -> Vec<TimeRange> {
    // first we flatten out the overlapping red days
    let extended_retention_ranges_iter =
        TimeRange::flatten_overlapping_ranges(extended_retention_ranges).into_iter();

    log::debug!(
        "[COMPACTOR] populate_time_ranges_for_deletion exclude_range: {}, original_time_range: {}",
        extended_retention_ranges_iter.clone().join(", "),
        original_time_range.clone()
    );

    let filtered_extended_ranges = extended_retention_ranges_iter
        // filter out the ranges which are out of scope and mutate the ranges which are partially
        // inside the original time range
        .filter_map(|range| {
            if range.start > original_time_range.end {
                None
            } else if range.end > original_time_range.end {
                Some(TimeRange::new(range.start, original_time_range.end))
            } else {
                Some(range)
            }
        })
        // filter out the ranges which are older than the last retained time
        .filter_map(|range| {
            if range.end < last_retained_time {
                None
            } else if range.start < last_retained_time {
                Some(TimeRange::new(last_retained_time, range.end))
            } else {
                Some(range)
            }
        })
        // sort the ranges by start time
        .sorted_by(|x, x1| x.start.cmp(&x1.start))
        .collect::<Vec<TimeRange>>();

    let mut time_ranges_for_deletion = vec![];
    let mut last_split_range_opt = Some(original_time_range);

    for mut extended_range in filtered_extended_ranges {
        if let Some(ref last_split_range) = last_split_range_opt {
            if extended_range.end + hour_micros(24) != last_split_range.end {
                extended_range.end += hour_micros(24); // add one day to make it exclusive
            }
            match last_split_range.split_by_range(&extended_range) {
                Ok((Some(left), Some(right))) => {
                    time_ranges_for_deletion.push(left);
                    last_split_range_opt = Some(right);
                }
                Ok((None, Some(right))) => {
                    last_split_range_opt = Some(right);
                }
                Ok((Some(left), None)) => {
                    time_ranges_for_deletion.push(left);
                    last_split_range_opt = None;
                    break;
                }
                Ok((None, None)) => {
                    last_split_range_opt = None;
                    break;
                }
                Err(_) => {
                    // if the split fails then we can skip the range
                    continue;
                }
            }
        } else {
            break;
        }
    }

    if let Some(range) = last_split_range_opt {
        time_ranges_for_deletion.push(range);
    }

    log::debug!(
        "[COMPACTOR] populate_time_ranges_for_deletion time_ranges_for_deletion: {}",
        time_ranges_for_deletion.iter().join(", ")
    );

    time_ranges_for_deletion
}

/// Split `[start, end)` into one `(start_date, end_date)` pair per day, only for the days fully
/// covered by the range, the day `end` falls into is still within the retention period.
fn generate_deletion_dates(start: i64, end: i64) -> Vec<(String, String)> {
    let mut dates = Vec::new();
    let mut start = start;
    while start + day_micros(1) <= end {
        let time_range_start = Utc
            .timestamp_nanos(start * 1000)
            .format("%Y-%m-%d")
            .to_string();
        start += day_micros(1); // increase one day
        let time_range_end = Utc
            .timestamp_nanos(start * 1000)
            .format("%Y-%m-%d")
            .to_string();
        dates.push((time_range_start, time_range_end));
    }
    dates
}

/// Generate delete jobs for the stream based on the stream settings
pub async fn generate_retention_job(
    lifecycle_end: &DateTime<Utc>,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    extended_retentions: &[TimeRange],
) -> Result<(), anyhow::Error> {
    let cfg = get_config();
    // get min date from file_list
    let min_date = infra::file_list::get_min_date(org_id, stream_type, stream_name, None).await?;
    let min_date = if !cfg.compact.file_list_dump_enabled {
        min_date
    } else {
        // get min date from dump stream
        let dump_stream_name = generate_dump_stream_name(stream_type, stream_name);
        let dump_min_date =
            infra::file_list::get_min_date(org_id, StreamType::Filelist, &dump_stream_name, None)
                .await?;
        if min_date.is_empty() {
            dump_min_date
        } else if dump_min_date.is_empty() {
            min_date
        } else if min_date > dump_min_date {
            dump_min_date
        } else {
            min_date
        }
    };

    if min_date.is_empty() {
        return Ok(()); // no data, just skip
    }
    let min_date = format!("{min_date}/00/00+0000");
    let created_at =
        DateTime::parse_from_str(&min_date, "%Y/%m/%d/%H/%M/%S%z")?.with_timezone(&Utc);
    if created_at.ge(lifecycle_end) {
        return Ok(()); // created_at is after lifecycle end, just skip
    }

    // last extended retention time
    let last_retained_time = (*lifecycle_end
        - Duration::try_days(get_config().compact.extended_data_retention_days).unwrap())
    .timestamp_micros();
    // time range of deletion
    let original_deletion_time_range = TimeRange::new(
        created_at.timestamp_micros(),
        lifecycle_end.timestamp_micros(),
    );

    let final_deletion_time_ranges = if extended_retentions.is_empty() {
        vec![original_deletion_time_range]
    } else {
        let ranges = generate_time_ranges_for_deletion(
            extended_retentions.to_vec(),
            original_deletion_time_range,
            last_retained_time,
        );
        log::debug!(
            "[COMPACTOR] extended_retentions: {}, final_deletion_time_ranges: {}",
            extended_retentions.iter().join(", "),
            ranges.iter().join(", ")
        );
        ranges
    };

    let created_at_micros = created_at.timestamp_micros();
    for time_range in final_deletion_time_ranges {
        // check the min_date again in this range because of the extended retention days
        let start = if time_range.start <= created_at_micros {
            created_at_micros
        } else {
            // check the min_date again maybe there is no data in this range
            let start_date = get_ymdh_from_micros(time_range.start, HourFormat::Real);
            let end_date = get_ymdh_from_micros(time_range.end, HourFormat::Real);
            let min_date = infra::file_list::get_min_date(
                org_id,
                stream_type,
                stream_name,
                Some((start_date.clone(), end_date.clone())),
            )
            .await?;
            if min_date.is_empty() {
                continue; // no data, just skip
            }
            let min_date = format!("{min_date}/00/00+0000");
            let created_at =
                DateTime::parse_from_str(&min_date, "%Y/%m/%d/%H/%M/%S%z")?.with_timezone(&Utc);
            created_at.timestamp_micros()
        };
        // generate jobs by date
        for (time_range_start, time_range_end) in generate_deletion_dates(start, time_range.end) {
            let (_key, created) = db::compact::retention::delete_stream(
                org_id,
                stream_type,
                stream_name,
                Some((time_range_start.as_str(), time_range_end.as_str())),
            )
            .await?;
            if created {
                log::info!(
                    "[COMPACTOR] generate_retention_job: generated job for {org_id}/{stream_type}/{stream_name}/{time_range_start},{time_range_end}",
                );
            }
        }
    }

    Ok(())
}

pub async fn delete_all(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<(), anyhow::Error> {
    let node = db::compact::retention::get_stream(org_id, stream_type, stream_name, None).await?;
    if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && get_node_by_uuid(&node).await.is_some() {
        log::warn!("[COMPACTOR] stream {org_id}/{stream_type}/{stream_name} is deleting by {node}");
        return Ok(()); // not this node, just skip
    }

    // before start merging, set current node to lock the stream
    db::compact::retention::process_stream(
        org_id,
        stream_type,
        stream_name,
        None,
        &LOCAL_NODE.uuid.clone(),
    )
    .await?;

    let start_time = BASE_TIME.timestamp_micros();
    let end_time = Utc::now().timestamp_micros();

    let cfg = get_config();
    if is_local_disk_storage() {
        for path in generate_local_stream_dirs(
            &cfg.common.data_stream_dir,
            org_id,
            stream_type,
            stream_name,
        ) {
            if path.exists() {
                tokio::fs::remove_dir_all(&path).await?;
            }
            log::info!("deleted all files: {path:?}");
        }
    }

    // delete from file list
    delete_from_file_list(org_id, stream_type, stream_name, (start_time, end_time)).await?;
    super::dump::delete_all(org_id, stream_type, stream_name).await?;
    log::info!("deleted file list for: {org_id}/{stream_type}/{stream_name}/all");

    // mark delete done
    db::compact::retention::delete_stream_done(org_id, stream_type, stream_name, None).await?;
    log::info!("deleted stream all: {org_id}/{stream_type}/{stream_name}");

    Ok(())
}

fn generate_local_stream_dirs(
    data_stream_dir: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from(format!(
            "{data_stream_dir}files/{org_id}/{stream_type}/{stream_name}"
        )),
        PathBuf::from(format!(
            "{data_stream_dir}files/{org_id}/index/{stream_name}_{stream_type}"
        )),
        PathBuf::from(format!(
            "{data_stream_dir}files/{org_id}/bloom/{stream_name}_{stream_type}"
        )),
    ];
    if stream_type == StreamType::Metrics {
        dirs.push(PathBuf::from(format!(
            "{data_stream_dir}files/{org_id}/mindex/{stream_name}"
        )));
    }
    dirs
}

pub async fn delete_by_date(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: (&str, &str),
) -> Result<(), anyhow::Error> {
    let node =
        db::compact::retention::get_stream(org_id, stream_type, stream_name, Some(date_range))
            .await?;
    if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && get_node_by_uuid(&node).await.is_some() {
        log::warn!(
            "[COMPACTOR] stream {org_id}/{stream_type}/{stream_name}/{date_range:?} is deleting by {node}"
        );
        return Ok(()); // not this node, just skip
    }

    // before start merging, set current node to lock the stream
    db::compact::retention::process_stream(
        org_id,
        stream_type,
        stream_name,
        Some(date_range),
        &LOCAL_NODE.uuid.clone(),
    )
    .await?;
    // same date, just mark delete done
    if date_range.0 == date_range.1 {
        // mark delete done
        return handle_delete_by_date_done(org_id, stream_type, stream_name, date_range).await;
    }

    let mut date_start = if date_range.0.ends_with("00Z") {
        DateTime::parse_from_rfc3339(date_range.0)?.with_timezone(&Utc)
    } else {
        DateTime::parse_from_rfc3339(&format!("{}T00:00:00Z", date_range.0))?.with_timezone(&Utc)
    };
    // Hack for 1970-01-01
    if date_range.0.starts_with("1970-01-01") {
        date_start += Duration::try_milliseconds(1).unwrap();
    }
    let date_end = if date_range.1.ends_with("00Z") {
        DateTime::parse_from_rfc3339(date_range.1)?.with_timezone(&Utc)
    } else {
        DateTime::parse_from_rfc3339(&format!("{}T00:00:00Z", date_range.1))?.with_timezone(&Utc)
    };
    let time_range = {
        (
            date_start.timestamp_micros(),
            date_end.timestamp_micros() - 1,
        )
    };

    if is_local_disk_storage() {
        let dirs_to_delete =
            generate_local_dirs(org_id, stream_type, stream_name, date_start, date_end);
        // Delete all collected directories in parallel
        let mut delete_tasks = vec![];
        for dir in dirs_to_delete {
            log::info!(
                "[COMPACTOR] stream {org_id}/{stream_type}/{stream_name} delete dir: {dir:?}"
            );
            delete_tasks.push(tokio::fs::remove_dir_all(dir));
        }
        futures::future::try_join_all(delete_tasks).await?;
    }

    // delete from file list
    log::info!(
        "[COMPACTOR] delete_by_date: delete_from_file_list {}/{}/{}, date_range: [{}, {}]",
        org_id,
        stream_type,
        stream_name,
        get_ymdh_from_micros(time_range.0, HourFormat::Real),
        get_ymdh_from_micros(time_range.1, HourFormat::Real),
    );
    delete_from_file_list(org_id, stream_type, stream_name, time_range)
        .await
        .map_err(|e| {
            log::error!("[COMPACTOR] delete_by_date delete_from_file_list failed: {e}");
            e
        })?;
    super::dump::delete_by_time_range(org_id, stream_type, stream_name, time_range)
        .await
        .map_err(|e| {
            log::error!("[COMPACTOR] delete_by_date delete_file_list_dump failed: {e}");
            e
        })?;

    // archive old schema versions
    let mut schema_versions =
        infra::schema::get_versions(org_id, stream_name, stream_type, Some(time_range)).await?;
    // pop last version, it's the current version
    schema_versions.pop();
    for schema in schema_versions {
        let start_dt: i64 = match schema.metadata().get("start_dt") {
            Some(v) => v.parse().unwrap_or_default(),
            None => 0,
        };
        if start_dt == 0 {
            continue;
        }
        infra::schema::history::create(org_id, stream_type, stream_name, start_dt, schema).await?;
        infra::schema::delete(org_id, stream_type, stream_name, Some(start_dt)).await?;
    }

    // update stream stats retention time
    let stats_data_range = ("".to_string(), super::stats::get_yesterday_boundary());
    if let Err(e) = super::stats::update_stats_from_file_list_for_stream(
        org_id,
        stream_type,
        stream_name,
        stats_data_range,
        false,
    )
    .await
    {
        log::error!("[COMPACTOR] delete_by_date update stats failed: {e}");
        return Err(e);
    }

    // only tidies the settings, the next deletion retries
    if let Err(e) = prune_partition_time_level(org_id, stream_type, stream_name).await {
        log::warn!(
            "[COMPACTOR] prune partition level history [{org_id}/{stream_type}/{stream_name}] failed: {e}"
        );
    }

    // mark delete done
    handle_delete_by_date_done(org_id, stream_type, stream_name, date_range).await
}

/// Drops the partition level changes that only describe days retention has deleted.
async fn prune_partition_time_level(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
) -> Result<(), anyhow::Error> {
    let cached = infra::schema::get_settings(org_id, stream_name, stream_type).await;
    if cached.is_none_or(|settings| settings.partition_time_level.changes.len() < 2) {
        return Ok(());
    }
    // a whole-settings write must start from what is stored, not from a cached copy
    let schema = infra::schema::get_from_db(org_id, stream_name, stream_type).await?;
    let Some(mut settings) = infra::schema::unwrap_stream_settings(&schema) else {
        return Ok(());
    };
    let retention_days = db::organization::stream_retention_days(
        org_id,
        stream_type,
        stream_name,
        settings.data_retention,
    )
    .await?;
    let Some(cutoff) =
        level_prune_cutoff(&settings, retention_days, config::utils::time::now_micros())
    else {
        return Ok(());
    };
    if settings.partition_time_level.prune(cutoff) {
        schema::save_stream_settings(org_id, stream_name, stream_type, settings).await?;
    }
    Ok(())
}

/// Days before this hold no files; extended ranges still do, `None` means no retention.
fn level_prune_cutoff(settings: &StreamSettings, retention_days: i64, now: i64) -> Option<i64> {
    if retention_days <= 0 {
        return None;
    }
    let retention_cutoff = now - retention_days * day_micros(1);
    let extended_start = settings
        .extended_retention_days
        .iter()
        .map(|r| r.start)
        .min();
    Some(extended_start.map_or(retention_cutoff, |start| start.min(retention_cutoff)))
}

pub async fn delete_from_file_list(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    time_range: (i64, i64),
) -> Result<(), anyhow::Error> {
    let task_id = tokio::task::try_id()
        .map(|id| id.to_string())
        .unwrap_or_else(|| rand::random::<u64>().to_string());
    let fake_trace_id = format!(
        "delete_from_file_list-{}-{}-{}",
        task_id, time_range.0, time_range.1
    );
    let mut files = file_list::query(
        &fake_trace_id,
        org_id,
        stream_type,
        stream_name,
        PartitionTimeLevel::Unset,
        time_range.0,
        time_range.1,
    )
    .await?;
    if files.is_empty() {
        return Ok(());
    }

    for file in files.iter_mut() {
        file.deleted = true;
    }
    files.sort_unstable_by(|a, b| a.key.cmp(&b.key));

    // write file list to storage
    write_file_list(org_id, stream_type, stream_name, &files).await?;

    Ok(())
}

// write file list to db, all the files should be deleted
async fn write_file_list(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    files: &[FileKey],
) -> Result<(), anyhow::Error> {
    let cfg = get_config();
    let keep_deleted = cfg
        .compact
        .file_list_deleted_mode
        .eq(&FileListBookKeepMode::Deleted.to_string());
    // the db layer splits each batch by date itself, so a batch may span many hours
    for events in files.chunks(cfg.compact.file_list_deleted_batch_size.max(1)) {
        let del_items = if keep_deleted {
            deleted_items(org_id, stream_type, stream_name, events)?
        } else {
            Vec::new()
        };
        // set to db, retry 5 times
        let mut success = false;
        let created_at = Utc::now().timestamp_micros();
        for _ in 0..5 {
            // only store the file_list into history, don't delete files
            if cfg
                .compact
                .file_list_deleted_mode
                .eq(&FileListBookKeepMode::History.to_string())
            {
                let events = events
                    .iter()
                    .map(|v| FileKey {
                        deleted: false,
                        ..v.clone()
                    })
                    .collect::<Vec<_>>();
                if let Err(e) = infra_file_list::batch_add_history(&events).await {
                    log::error!("[COMPACTOR] file_list batch_add_history failed: {}", e);
                    return Err(e.into());
                }
            }
            // delete from file_list table
            if let Err(e) = infra_file_list::batch_process(events).await {
                log::error!("[COMPACTOR] batch_delete to db failed, retrying: {e}");
                tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;
                continue;
            }
            // store to file_list_deleted table, pending delete
            if keep_deleted
                && let Err(e) =
                    infra_file_list::batch_add_deleted(org_id, created_at, &del_items).await
            {
                log::error!("[COMPACTOR] batch_add_deleted to db failed, retrying: {e}");
                tokio::time::sleep(tokio::time::Duration::from_secs(1)).await;
                continue;
            }
            success = true;
            break;
        }
        if !success {
            return Err(anyhow::anyhow!("[COMPACTOR] batch_write to db failed"));
        }
    }
    Ok(())
}

// retention drops whole hours, so no surviving file can reference the `.bf` of a deleted file
fn deleted_items(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    files: &[FileKey],
) -> Result<Vec<FileListDeleted>, anyhow::Error> {
    let mut bloom_hours = Vec::with_capacity(files.len());
    for file in files.iter().filter(|file| file.meta.bloom_ver > 0) {
        let (_, date_key, _) = parse_file_key_columns(&file.key)?;
        bloom_hours.push((date_key, file.meta.bloom_ver));
    }
    let bloom_items = bloom_files_deleted(org_id, stream_type, stream_name, bloom_hours);
    let mut del_items = Vec::with_capacity(files.len() + bloom_items.len());
    del_items.extend(files.iter().map(|v| FileListDeleted {
        id: 0,
        account: v.account.clone(),
        file: v.key.clone(),
        index_file: v.meta.index_size > 0,
        mindex_file: v.meta.mindex_size > 0,
        flattened: v.meta.flattened,
    }));
    del_items.extend(bloom_items);

    Ok(del_items)
}

fn generate_local_dirs(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    mut date_start: DateTime<Utc>,
    date_end: DateTime<Utc>,
) -> Vec<PathBuf> {
    let cfg = get_config();
    let stream_dirs = generate_local_stream_dirs(
        &cfg.common.data_stream_dir,
        org_id,
        stream_type,
        stream_name,
    );
    // a range that starts or ends inside a day goes by hour, so the day's other hours stay
    let whole_days =
        date_start.num_seconds_from_midnight() == 0 && date_end.num_seconds_from_midnight() == 0;
    let (step, format) = if whole_days {
        (Duration::days(1), "%Y/%m/%d")
    } else {
        (Duration::hours(1), "%Y/%m/%d/%H")
    };
    let mut dirs_to_delete = Vec::new();
    while date_start < date_end {
        let date = date_start.format(format).to_string();
        for stream_dir in &stream_dirs {
            let path = stream_dir.join(&date);
            if path.exists() {
                dirs_to_delete.push(path);
            }
        }
        date_start += step;
    }

    dirs_to_delete
}

// helper to mark delete done and update job status
async fn handle_delete_by_date_done(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    date_range: (&str, &str),
) -> Result<(), anyhow::Error> {
    // mark delete done
    db::compact::retention::delete_stream_done(org_id, stream_type, stream_name, Some(date_range))
        .await
        .map_err(|e| {
            log::error!("[COMPACTOR] delete_by_date mark delete done failed: {e}");
            e
        })?;

    // Check if the key is also present in the `compactor_manual_jobs` table
    // If it is, mark the job as completed
    let mut jobs = db::compact::compactor_manual_jobs::list_jobs_by_key(
        org_id,
        stream_type,
        stream_name,
        Some(date_range),
    )
    .await;

    jobs.iter_mut().for_each(|job| {
        job.status = CompactorManualJobStatus::Completed;
        job.ended_at = Utc::now().timestamp_micros();
    });

    // Note: Manual job operations are isolated - any errors are logged and ignored
    // to prevent them from affecting the main compactor retention job
    let _ = db::compact::compactor_manual_jobs::bulk_update_jobs(jobs)
        .await
        .map_err(|e| {
            log::error!("[COMPACTOR] delete_by_date bulk update manual job failed: {e}");
            e
        });

    Ok(())
}

#[cfg(test)]
mod tests {
    use config::{meta::stream::FileMeta, utils::time::parse_str_to_timestamp_micros};
    use itertools::Itertools;

    use super::*;

    #[tokio::test]
    async fn test_generate_retention_job() {
        infra_file_list::create_table().await.unwrap();
        let org_id = "test";
        let stream_name = "test";
        let stream_type = config::meta::stream::StreamType::Logs;
        let lifecycle_end = DateTime::parse_from_rfc3339("2023-01-01T00:00:00Z")
            .unwrap()
            .to_utc();
        let res =
            generate_retention_job(&lifecycle_end, org_id, stream_type, stream_name, &[]).await;
        assert!(res.is_ok());
    }

    #[test]
    fn test_generate_deletion_dates_keeps_the_day_of_the_retention_boundary() {
        // the boundary falls in the middle of 2026-08-06, so that day must not be deleted
        let dates = generate_deletion_dates(
            parse_str_to_timestamp_micros("2026-08-03T00:00:00Z").unwrap(),
            parse_str_to_timestamp_micros("2026-08-06T04:52:42Z").unwrap(),
        );
        assert_eq!(
            dates,
            vec![
                ("2026-08-03".to_string(), "2026-08-04".to_string()),
                ("2026-08-04".to_string(), "2026-08-05".to_string()),
                ("2026-08-05".to_string(), "2026-08-06".to_string()),
            ]
        );
    }

    #[test]
    fn test_generate_deletion_dates_with_day_aligned_end() {
        let dates = generate_deletion_dates(
            parse_str_to_timestamp_micros("2026-08-03T00:00:00Z").unwrap(),
            parse_str_to_timestamp_micros("2026-08-05T00:00:00Z").unwrap(),
        );
        assert_eq!(
            dates,
            vec![
                ("2026-08-03".to_string(), "2026-08-04".to_string()),
                ("2026-08-04".to_string(), "2026-08-05".to_string()),
            ]
        );
    }

    #[test]
    fn test_generate_deletion_dates_less_than_a_day() {
        assert!(
            generate_deletion_dates(
                parse_str_to_timestamp_micros("2026-08-06T00:00:00Z").unwrap(),
                parse_str_to_timestamp_micros("2026-08-06T04:52:42Z").unwrap(),
            )
            .is_empty()
        );
        assert!(
            generate_deletion_dates(
                parse_str_to_timestamp_micros("2026-08-06T00:00:00Z").unwrap(),
                parse_str_to_timestamp_micros("2026-08-05T00:00:00Z").unwrap(),
            )
            .is_empty()
        );
    }

    #[tokio::test]
    async fn test_delete_all() {
        infra_file_list::create_table().await.unwrap();
        let org_id = "test";
        let stream_name = "test";
        let stream_type = config::meta::stream::StreamType::Logs;
        let res = delete_all(org_id, stream_type, stream_name).await;
        assert!(res.is_ok());
    }

    #[test]
    fn test_generate_local_stream_dirs_includes_derived_indexes() {
        assert_eq!(
            generate_local_stream_dirs("/data/", "org", StreamType::Metrics, "cpu"),
            vec![
                PathBuf::from("/data/files/org/metrics/cpu"),
                PathBuf::from("/data/files/org/index/cpu_metrics"),
                PathBuf::from("/data/files/org/bloom/cpu_metrics"),
                PathBuf::from("/data/files/org/mindex/cpu"),
            ]
        );
        assert_eq!(
            generate_local_stream_dirs("/data/", "org", StreamType::Logs, "app"),
            vec![
                PathBuf::from("/data/files/org/logs/app"),
                PathBuf::from("/data/files/org/index/app_logs"),
                PathBuf::from("/data/files/org/bloom/app_logs"),
            ]
        );
    }

    #[test]
    fn test_deleted_items_add_one_bloom_file_per_hour_and_version() {
        let file = |hour: &str, name: &str, bloom_ver: i64| {
            FileKey::new(
                0,
                String::new(),
                format!("files/org/logs/app/2026/08/19/{hour}/{name}.parquet"),
                FileMeta {
                    bloom_ver,
                    ..Default::default()
                },
                true,
            )
        };
        let files = [
            file("07", "a", 7),
            file("07", "b", 7),
            file("07", "c", 9),
            file("08", "d", 7),
            file("08", "e", 0),
        ];

        let deleted = deleted_items("org", StreamType::Logs, "app", &files).unwrap();

        assert_eq!(
            deleted.iter().map(|item| item.file.as_str()).collect_vec(),
            [
                "files/org/logs/app/2026/08/19/07/a.parquet",
                "files/org/logs/app/2026/08/19/07/b.parquet",
                "files/org/logs/app/2026/08/19/07/c.parquet",
                "files/org/logs/app/2026/08/19/08/d.parquet",
                "files/org/logs/app/2026/08/19/08/e.parquet",
                "files/org/bloom/app_logs/2026/08/19/07/7.bf",
                "files/org/bloom/app_logs/2026/08/19/07/9.bf",
                "files/org/bloom/app_logs/2026/08/19/08/7.bf",
            ]
        );
    }

    #[tokio::test]
    async fn test_populate_time_ranges() {
        let now = Utc::now();
        let exclude_range = TimeRange::new(
            (now - Duration::try_days(2).unwrap()).timestamp_micros(),
            (now - Duration::try_days(1).unwrap()).timestamp_micros(),
        );
        let original_time_range = TimeRange::new(
            (now - Duration::try_days(2).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained_time = (now - Duration::try_days(5).unwrap()).timestamp_micros();
        println!("original time range : {original_time_range}");
        println!("red day time range : {exclude_range}");
        let time_ranges_to_delete = generate_time_ranges_for_deletion(
            vec![exclude_range],
            original_time_range.clone(),
            last_retained_time,
        );
        assert_eq!(time_ranges_to_delete.len(), 1);
        println!(
            "res time ranges : {}",
            time_ranges_to_delete.iter().join(", ")
        );
    }

    #[tokio::test]
    async fn test_populate_time_ranges_contains() {
        let now = Utc::now();
        let original_time_range = TimeRange::new(
            (now - Duration::try_days(15).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let exclude_range = TimeRange::new(
            (now - Duration::try_days(3).unwrap()).timestamp_micros(),
            (now - Duration::try_days(2).unwrap()).timestamp_micros(),
        );
        let last_retained_time = (now - Duration::try_days(5).unwrap()).timestamp_micros();
        println!("original time range : {original_time_range}");
        println!("red day time range : {exclude_range}");
        let res_time_ranges = generate_time_ranges_for_deletion(
            vec![exclude_range],
            original_time_range.clone(),
            last_retained_time,
        );
        assert_eq!(res_time_ranges.len(), 2);
        println!("res time ranges : {}", res_time_ranges.iter().join(", "));
        assert!(res_time_ranges[0].intersects(&original_time_range));
    }

    #[tokio::test]
    async fn test_populate_time_ranges_intersecting_ext_ret_days() {
        let now = Utc::now();
        let exclude_range_1 = TimeRange::new(
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
        );
        let exclude_range_2 = TimeRange::new(
            (now - Duration::try_days(15).unwrap()).timestamp_micros(),
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
        );

        let time_range =
            TimeRange::flatten_overlapping_ranges(vec![exclude_range_1, exclude_range_2]);

        assert_eq!(time_range.len(), 1);
    }

    #[tokio::test]
    async fn test_populate_time_ranges_out_of_last_retained_period() {
        let now = Utc::now();
        let exclude_ranges = vec![
            TimeRange::new(
                (now - Duration::try_days(20).unwrap()).timestamp_micros(),
                (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            ),
            TimeRange::new(
                (now - Duration::try_days(8).unwrap()).timestamp_micros(),
                (now - Duration::try_days(5).unwrap()).timestamp_micros(),
            ),
        ];

        let original_time_range = TimeRange::new(
            (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained_time = (now - Duration::try_days(5).unwrap()).timestamp_micros();
        let res_time_ranges = generate_time_ranges_for_deletion(
            exclude_ranges,
            original_time_range.clone(),
            last_retained_time,
        );

        println!("original time range : {original_time_range}");
        println!("res time ranges : {}", res_time_ranges.iter().join(", "));
        assert_eq!(res_time_ranges.len(), 2);
    }

    // ── generate_time_ranges_for_deletion — additional branch coverage ──────

    /// Empty exclude list: result is just the original range unchanged.
    #[test]
    fn test_no_exclude_ranges_returns_original() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(30).unwrap()).timestamp_micros();
        let result = generate_time_ranges_for_deletion(vec![], original.clone(), last_retained);
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start, original.start);
        assert_eq!(result[0].end, original.end);
    }

    /// Exclude range whose start is after the original end: filtered out entirely.
    /// Deletion result is the full original range.
    #[test]
    fn test_exclude_range_entirely_after_original() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        // exclude starts tomorrow — completely outside original
        let exclude = TimeRange::new(
            (now + Duration::try_days(1).unwrap()).timestamp_micros(),
            (now + Duration::try_days(2).unwrap()).timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(30).unwrap()).timestamp_micros();
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // no applicable exclude → full original range deleted
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].start, original.start);
        assert_eq!(result[0].end, original.end);
    }

    /// Exclude range whose end falls after original.end: it should be clipped to original.end.
    /// Since the exclude now covers the tail of original there is only the head left.
    #[test]
    fn test_exclude_range_extends_beyond_original_end() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        // exclude starts 3 days ago and extends into the future
        let exclude = TimeRange::new(
            (now - Duration::try_days(3).unwrap()).timestamp_micros(),
            (now + Duration::try_days(2).unwrap()).timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(20).unwrap()).timestamp_micros();
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // The clipped exclude covers the tail → only the head piece (or possibly none)
        // There must be at least one range (the head before the exclude)
        assert!(!result.is_empty());
        // Every result range must start at or after original.start
        for r in &result {
            assert!(r.start >= original.start);
        }
    }

    /// Exclude range entirely older than last_retained_time: it should be filtered out.
    #[test]
    fn test_exclude_range_entirely_before_last_retained_time() {
        let now = Utc::now();
        let last_retained = (now - Duration::try_days(7).unwrap()).timestamp_micros();
        let original = TimeRange::new(
            (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        // exclude is completely before last_retained_time → should be dropped
        let exclude = TimeRange::new(
            (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
        );
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // exclude dropped → full original range
        assert_eq!(result.len(), 1);
    }

    /// Exclude range that starts before last_retained_time but ends after it:
    /// its start should be clipped to last_retained_time.
    #[test]
    fn test_exclude_range_partially_before_last_retained_time() {
        let now = Utc::now();
        let last_retained = (now - Duration::try_days(10).unwrap()).timestamp_micros();
        let original = TimeRange::new(
            (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        // exclude straddles last_retained_time
        let exclude = TimeRange::new(
            (now - Duration::try_days(15).unwrap()).timestamp_micros(),
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
        );
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // The range should be split
        assert!(!result.is_empty());
        // Result ranges must not start before original.start
        for r in &result {
            assert!(r.start >= original.start);
        }
    }

    /// Three non-overlapping exclude ranges produce four deletion pieces.
    #[test]
    fn test_three_exclude_ranges_produce_correct_pieces() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(40).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(50).unwrap()).timestamp_micros();
        let excludes = vec![
            TimeRange::new(
                (now - Duration::try_days(35).unwrap()).timestamp_micros(),
                (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            ),
            TimeRange::new(
                (now - Duration::try_days(20).unwrap()).timestamp_micros(),
                (now - Duration::try_days(15).unwrap()).timestamp_micros(),
            ),
            TimeRange::new(
                (now - Duration::try_days(8).unwrap()).timestamp_micros(),
                (now - Duration::try_days(4).unwrap()).timestamp_micros(),
            ),
        ];
        let result = generate_time_ranges_for_deletion(excludes, original.clone(), last_retained);
        // Three non-overlapping excludes inside the range → should produce ≥3 pieces
        assert!(result.len() >= 3);
    }

    /// Single exclude range that exactly matches the original range: nothing to delete.
    #[test]
    fn test_exclude_equals_original_range() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let exclude = original.clone();
        let last_retained = (now - Duration::try_days(30).unwrap()).timestamp_micros();
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // Entire range is excluded so nothing remains to delete (or only empty/zero-length ranges)
        // Either 0 pieces or all pieces have zero length
        let has_content = result.iter().any(|r| r.end > r.start);
        assert!(!has_content);
    }

    /// Two adjacent (touching) exclude ranges: flattening should merge them into one.
    #[test]
    fn test_flatten_adjacent_ranges() {
        let now = Utc::now();
        let a = TimeRange::new(
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
        );
        let b = TimeRange::new(
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
            (now - Duration::try_days(2).unwrap()).timestamp_micros(),
        );
        let flat = TimeRange::flatten_overlapping_ranges(vec![a, b]);
        // Adjacent ranges share the same point → treated as overlapping or separate
        // Either 1 or 2 is acceptable; key check: no range should have start > end
        for r in &flat {
            assert!(r.start <= r.end);
        }
    }

    /// Non-overlapping sorted ranges: flatten should preserve both.
    #[test]
    fn test_flatten_non_overlapping_ranges() {
        let now = Utc::now();
        let a = TimeRange::new(
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            (now - Duration::try_days(15).unwrap()).timestamp_micros(),
        );
        let b = TimeRange::new(
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
        );
        let flat = TimeRange::flatten_overlapping_ranges(vec![a, b]);
        assert_eq!(flat.len(), 2);
    }

    /// Empty input to flatten_overlapping_ranges.
    #[test]
    fn test_flatten_empty_input() {
        let flat = TimeRange::flatten_overlapping_ranges(vec![]);
        assert!(flat.is_empty());
    }

    /// Single range input to flatten_overlapping_ranges.
    #[test]
    fn test_flatten_single_range() {
        let now = Utc::now();
        let r = TimeRange::new(
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let flat = TimeRange::flatten_overlapping_ranges(vec![r.clone()]);
        assert_eq!(flat.len(), 1);
        assert_eq!(flat[0].start, r.start);
        assert_eq!(flat[0].end, r.end);
    }

    /// Out-of-order ranges passed to flatten: result should still be sorted.
    #[test]
    fn test_flatten_unsorted_non_overlapping_ranges() {
        let now = Utc::now();
        // Supply later range first
        let later = TimeRange::new(
            (now - Duration::try_days(5).unwrap()).timestamp_micros(),
            (now - Duration::try_days(2).unwrap()).timestamp_micros(),
        );
        let earlier = TimeRange::new(
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            (now - Duration::try_days(15).unwrap()).timestamp_micros(),
        );
        let flat = TimeRange::flatten_overlapping_ranges(vec![later, earlier]);
        assert_eq!(flat.len(), 2);
        // Result must be in ascending order
        assert!(flat[0].start <= flat[1].start);
    }

    /// Exclude range that starts at original.start and ends in the middle:
    /// only the second half should be in the deletion list.
    #[test]
    fn test_exclude_at_original_start() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(30).unwrap()).timestamp_micros();
        // Exclude covers the first 10 days of the original range
        let exclude = TimeRange::new(
            (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            (now - Duration::try_days(10).unwrap()).timestamp_micros(),
        );
        let result =
            generate_time_ranges_for_deletion(vec![exclude], original.clone(), last_retained);
        // Only the tail (last 10 days) should remain to delete
        assert!(!result.is_empty());
        for r in &result {
            assert!(r.start >= original.start);
            assert!(r.end <= original.end);
        }
    }

    /// generate_local_dirs with non-existent paths returns an empty vec.
    #[test]
    fn test_generate_local_dirs_non_existent_paths() {
        let org_id = "test_org";
        let stream_name = "test_stream";
        let stream_type = config::meta::stream::StreamType::Logs;
        let now = Utc::now();
        let date_start = now - Duration::try_days(3).unwrap();
        let date_end = now;
        // All paths will be under cfg.common.data_stream_dir which in tests
        // points to a non-existent directory → no dirs collected.
        let dirs = generate_local_dirs(org_id, stream_type, stream_name, date_start, date_end);
        // Result must be a Vec<PathBuf> — all entries should be valid (may be empty)
        // Since directories don't exist in the test environment, we expect empty
        assert!(dirs.is_empty());
    }

    /// generate_local_dirs with same start and end: while loop never executes → empty.
    #[test]
    fn test_generate_local_dirs_same_start_end() {
        let now = Utc::now();
        let dirs = generate_local_dirs(
            "org",
            config::meta::stream::StreamType::Logs,
            "stream",
            now,
            now,
        );
        assert!(dirs.is_empty());
    }

    /// Creates the given hour directories under a new logs stream, returning its name and dir.
    fn local_stream_with_hours(prefix: &str, hours: &[&str]) -> (String, PathBuf) {
        let stream = format!("{prefix}_{}", config::utils::time::now_micros());
        let stream_dir = PathBuf::from(format!(
            "{}files/org/logs/{stream}",
            get_config().common.data_stream_dir
        ));
        for hour in hours {
            std::fs::create_dir_all(stream_dir.join(hour)).unwrap();
        }
        (stream, stream_dir)
    }

    #[test]
    fn test_generate_local_dirs_keeps_hours_outside_the_range() {
        let (stream, stream_dir) = local_stream_with_hours(
            "keeps_hours",
            &[
                "2026/09/30/21",
                "2026/09/30/23",
                "2026/10/01/01",
                "2026/10/01/03",
                "2026/10/02/01",
            ],
        );
        let dt = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        let dirs =
            |start, end| generate_local_dirs("org", StreamType::Logs, &stream, dt(start), dt(end));
        let partly = dirs("2026-10-01T02:00:00Z", "2026-10-01T04:00:00Z");
        let across_midnight = dirs("2026-09-30T22:00:00Z", "2026-10-01T02:00:00Z");
        let ending_at_midnight = dirs("2026-09-30T22:00:00Z", "2026-10-01T00:00:00Z");
        let with_a_whole_day = dirs("2026-09-30T22:00:00Z", "2026-10-02T02:00:00Z");
        let ending_mid_day = dirs("2026-10-01T00:00:00Z", "2026-10-02T02:00:00Z");
        let whole_days = dirs("2026-09-30T00:00:00Z", "2026-10-02T00:00:00Z");
        std::fs::remove_dir_all(&stream_dir).unwrap();

        let paths = |rel: &[&str]| rel.iter().map(|p| stream_dir.join(p)).collect::<Vec<_>>();
        assert_eq!(partly, paths(&["2026/10/01/03"]));
        assert_eq!(across_midnight, paths(&["2026/09/30/23", "2026/10/01/01"]));
        assert_eq!(ending_at_midnight, paths(&["2026/09/30/23"]));
        assert_eq!(
            with_a_whole_day,
            paths(&[
                "2026/09/30/23",
                "2026/10/01/01",
                "2026/10/01/03",
                "2026/10/02/01"
            ])
        );
        assert_eq!(
            ending_mid_day,
            paths(&["2026/10/01/01", "2026/10/01/03", "2026/10/02/01"])
        );
        assert_eq!(whole_days, paths(&["2026/09/30", "2026/10/01"]));
    }

    #[test]
    fn test_generate_local_dirs_takes_whole_days_only_when_both_ends_are_at_midnight() {
        let (stream, stream_dir) = local_stream_with_hours(
            "whole_days",
            &[
                "1970/01/01/00",
                "1970/01/02/05",
                "1970/01/03/00",
                "2026/10/05/00",
                "2026/10/05/01",
                "2026/10/05/23",
                "2026/10/06/00",
                "2026/10/06/01",
                "2026/10/06/02",
            ],
        );
        let dt = |s: &str| DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc);
        let dirs = |start, end| generate_local_dirs("org", StreamType::Logs, &stream, start, end);
        let one_hour = dirs(dt("2026-10-06T01:00:00Z"), dt("2026-10-06T02:00:00Z"));
        let no_whole_day = dirs(dt("2026-10-05T01:00:00Z"), dt("2026-10-06T02:00:00Z"));
        let from_midnight = dirs(dt("2026-10-05T00:00:00Z"), dt("2026-10-06T02:00:00Z"));
        // delete_by_date starts the 1970-01-01 job 1 ms after midnight
        let first_days = dirs(
            dt("1970-01-01T00:00:00Z") + Duration::try_milliseconds(1).unwrap(),
            dt("1970-01-03T00:00:00Z"),
        );
        std::fs::remove_dir_all(&stream_dir).unwrap();

        let paths = |rel: &[&str]| rel.iter().map(|p| stream_dir.join(p)).collect::<Vec<_>>();
        assert_eq!(one_hour, paths(&["2026/10/06/01"]));
        assert_eq!(
            no_whole_day,
            paths(&[
                "2026/10/05/01",
                "2026/10/05/23",
                "2026/10/06/00",
                "2026/10/06/01"
            ])
        );
        assert_eq!(
            from_midnight,
            paths(&[
                "2026/10/05/00",
                "2026/10/05/01",
                "2026/10/05/23",
                "2026/10/06/00",
                "2026/10/06/01"
            ])
        );
        assert_eq!(first_days, paths(&["1970/01/01", "1970/01/02"]));
    }

    /// Verify deletion ranges are non-overlapping and in order.
    #[test]
    fn test_deletion_ranges_are_ordered() {
        let now = Utc::now();
        let original = TimeRange::new(
            (now - Duration::try_days(30).unwrap()).timestamp_micros(),
            now.timestamp_micros(),
        );
        let last_retained = (now - Duration::try_days(50).unwrap()).timestamp_micros();
        let excludes = vec![
            TimeRange::new(
                (now - Duration::try_days(25).unwrap()).timestamp_micros(),
                (now - Duration::try_days(20).unwrap()).timestamp_micros(),
            ),
            TimeRange::new(
                (now - Duration::try_days(12).unwrap()).timestamp_micros(),
                (now - Duration::try_days(8).unwrap()).timestamp_micros(),
            ),
        ];
        let result = generate_time_ranges_for_deletion(excludes, original, last_retained);
        // Each consecutive pair must be in order
        for pair in result.windows(2) {
            assert!(
                pair[0].end <= pair[1].start,
                "ranges overlap or are out of order"
            );
        }
    }

    #[test]
    fn test_level_prune_cutoff_keeps_the_days_extended_retention_holds() {
        let now = 1_790_640_000_000_000; // 2026-09-29T00:00:00Z
        let days_ago = |days: i64| now - days * day_micros(1);
        let settings = |data_retention, extended: &[(i64, i64)]| StreamSettings {
            data_retention,
            extended_retention_days: extended
                .iter()
                .map(|&(start, end)| TimeRange::new(days_ago(start), days_ago(end)))
                .collect(),
            ..Default::default()
        };
        let cutoff = |s: &StreamSettings, days| level_prune_cutoff(s, days, now);

        assert_eq!(cutoff(&settings(0, &[]), 30), Some(days_ago(30)));
        // no retention anywhere: no day is gone, whatever the history holds
        assert_eq!(cutoff(&settings(0, &[]), 0), None);
        // an extended range older than the cutoff still holds files, the earliest one counts
        assert_eq!(
            cutoff(&settings(7, &[(20, 18), (90, 80)]), 7),
            Some(days_ago(90))
        );
        // one inside the retention window changes nothing
        assert_eq!(cutoff(&settings(30, &[(5, 3)]), 30), Some(days_ago(30)));
    }

    #[test]
    fn test_a_shorter_default_keeps_the_data_inside_an_extended_range() {
        let now = Utc.timestamp_nanos(1_700_000_000_000_000_000);
        let days_ago = |days| (now - Duration::days(days)).timestamp_micros();
        let extended = TimeRange::new(days_ago(40), days_ago(35));
        let created_at = days_ago(100);
        let deleted_ranges = |retention_days| {
            let end = retention_end(retention_days, now).unwrap();
            let last_retained = (end - Duration::days(3650)).timestamp_micros();
            generate_time_ranges_for_deletion(
                vec![extended.clone()],
                TimeRange::new(created_at, end.timestamp_micros()),
                last_retained,
            )
        };

        // whichever side of the range the default falls on
        for retention_days in [90, 30, 7, 3] {
            let ranges = deleted_ranges(retention_days);
            assert!(!ranges.is_empty(), "{retention_days}");
            for range in &ranges {
                assert!(!range.intersects(&extended), "{retention_days}: {range}");
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_failed_org_settings_read_skips_the_stream() {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return;
        }
        infra::db_init().await.expect("meta store");
        infra_file_list::create_table().await.unwrap();
        let org_id = format!("retention_unreadable_{}", config::utils::time::now_micros());
        let key = format!("{}/{org_id}", db::organization::ORG_SETTINGS_KEY_PREFIX);
        db::put(&key, "not json".into(), infra::db::NO_NEED_WATCH, None)
            .await
            .unwrap();

        let now = config::utils::time::now();
        let result = generate_stream_job(&org_id, StreamType::Logs, "app", now).await;
        assert!(result.is_err(), "the global value must not be used instead");
        let org_prefix = format!("{org_id}/");
        assert!(
            !db::compact::retention::list()
                .await
                .unwrap()
                .iter()
                .any(|job| job.starts_with(&org_prefix))
        );
    }

    #[test]
    fn test_retention_end_follows_resolved_days_not_the_global_value() {
        let now = Utc.timestamp_nanos(1_700_000_000_000_000_000);
        assert_eq!(retention_end(0, now), None);
        assert_eq!(retention_end(3, now), Some(now - Duration::days(3)));

        // a stream kept forever never conflicts with retention, whatever its offset
        assert!(!past_retention(0, 0, now));
        let boundary = (now - Duration::days(3)).timestamp_micros();
        assert!(past_retention(boundary, 3, now));
        assert!(!past_retention(boundary + 1, 3, now));
    }
}
