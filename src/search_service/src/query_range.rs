// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

use config::{
    get_config,
    meta::{
        search::Request,
        stream::StreamType,
        user::{User, UserRole},
    },
    utils::query_range::{clamp_start_time, get_default_max_query_range},
};

use crate::input::{RangeLimit, SearchInput};

/// Get the maximum query range considering service-account restrictions,
/// stream settings, and the global default.
pub async fn get_settings_max_query_range(
    stream_max_query_range: i64,
    org_id: &str,
    user_id: Option<&str>,
) -> i64 {
    let effective_max_query_range = get_default_max_query_range(stream_max_query_range);
    let Some(user_id) = user_id else {
        return effective_max_query_range;
    };

    match db::user::get(Some(org_id), user_id).await.ok().flatten() {
        Some(user) => get_max_query_range_by_user_role(stream_max_query_range, &user),
        None => effective_max_query_range,
    }
}

/// Apply service-account-specific restrictions to a stream's maximum query range.
pub fn get_max_query_range_by_user_role(stream_max_query_range: i64, user: &User) -> i64 {
    let cfg = get_config();
    let effective_max_query_range = get_default_max_query_range(stream_max_query_range);
    if user.role == UserRole::ServiceAccount {
        let max_query_range_sa = cfg.limit.max_query_range_for_sa;
        return if max_query_range_sa > 0 && effective_max_query_range > 0 {
            std::cmp::min(effective_max_query_range, max_query_range_sa)
        } else if max_query_range_sa > 0 {
            max_query_range_sa
        } else {
            effective_max_query_range
        };
    }

    log::debug!(
        "get_max_query_range_if_sa stream_max_query_range: {effective_max_query_range}, user_role: {:?}",
        user.role
    );
    effective_max_query_range
}

/// The maximum query range of `stream_names` in hours; 0 is unlimited.
/// The strictest stream wins, so a query cannot widen one stream's limit by reading another.
pub async fn get_max_query_range(
    stream_names: &[String],
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
) -> i64 {
    // Enrichment tables have no retention and must be searched in full.
    if stream_type == StreamType::EnrichmentTables {
        return 0;
    }

    let user = db::user::get(Some(org_id), user_id).await.ok().flatten();
    strictest_stream_range(stream_names, org_id, stream_type, user.as_ref()).await
}

/// Applies the input's range limit to its request and returns the note its response reports.
pub(crate) async fn apply_range_limit(
    input: &mut SearchInput,
    stream_names: &[String],
) -> Option<String> {
    if input.range_limit == RangeLimit::Skip || input.stream_type == StreamType::EnrichmentTables {
        return None;
    }

    let user = match &input.user_id {
        Some(user_id) => db::user::get(Some(&input.org_id), user_id)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let hours = strictest_stream_range(
        stream_names,
        &input.org_id,
        input.stream_type,
        user.as_ref(),
    )
    .await;
    cut_window(&input.trace_id, &mut input.req, hours)
}

/// The strictest max query range of `stream_names` for `user`, in hours; 0 is unlimited.
async fn strictest_stream_range(
    stream_names: &[String],
    org_id: &str,
    stream_type: StreamType,
    user: Option<&User>,
) -> i64 {
    futures::future::join_all(
        stream_names
            .iter()
            .map(|stream_name| infra::schema::get_settings(org_id, stream_name, stream_type)),
    )
    .await
    .into_iter()
    .flatten()
    .map(|settings| match user {
        Some(user) => get_max_query_range_by_user_role(settings.max_query_range, user),
        None => get_default_max_query_range(settings.max_query_range),
    })
    .reduce(strictest)
    .unwrap_or(0)
}

/// Cuts `req` to its newest `max_query_range` hours; returns the note when it cut.
fn cut_window(trace_id: &str, req: &mut Request, max_query_range: i64) -> Option<String> {
    let clamped = clamp_start_time(req.query.start_time, req.query.end_time, max_query_range)?;
    req.query.start_time = clamped;
    log::info!(
        "[trace_id {trace_id}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {clamped}"
    );
    Some(format!(
        "Query duration is modified due to query range restriction of {max_query_range} hours"
    ))
}

/// The stricter of two limits in hours, where 0 or less is unlimited.
fn strictest(a: i64, b: i64) -> i64 {
    match (a, b) {
        (a, b) if a <= 0 => b.max(0),
        (a, b) if b <= 0 => a,
        (a, b) => a.min(b),
    }
}

#[cfg(test)]
mod tests {
    use config::meta::{search::Request, stream::StreamType};

    use super::{
        RangeLimit, SearchInput, apply_range_limit, cut_window, get_max_query_range, strictest,
    };

    #[test]
    fn the_strictest_limit_wins_and_zero_is_unlimited() {
        assert_eq!(strictest(5, 2), 2);
        assert_eq!(strictest(0, 3), 3);
        assert_eq!(strictest(4, 0), 4);
        assert_eq!(strictest(0, 0), 0);
        assert_eq!(strictest(-1, 6), 6);
        assert_eq!(strictest(6, -1), 6);
    }

    #[test]
    fn cut_window_keeps_the_newest_hours() {
        const HOUR: i64 = 3_600_000_000;
        let mut req = Request::default();
        req.query.start_time = 0;
        req.query.end_time = 10 * HOUR;
        assert!(cut_window("t", &mut req, 0).is_none());
        assert_eq!(req.query.start_time, 0);
        let note = cut_window("t", &mut req, 2).unwrap();
        assert_eq!(req.query.start_time, 8 * HOUR);
        assert!(note.contains("restriction of 2 hours"));
    }

    #[tokio::test]
    async fn a_skipped_limit_leaves_the_window_untouched() {
        let mut req = Request::default();
        req.query.end_time = 10;
        let mut input =
            SearchInput::new("t", "org", StreamType::Logs, req).with_range_limit(RangeLimit::Skip);
        assert!(apply_range_limit(&mut input, &[]).await.is_none());
        assert_eq!(input.req.query.start_time, 0);
    }

    #[tokio::test]
    async fn enrichment_tables_have_no_max_query_range() {
        let streams = ["geo".to_string()];
        let hours = get_max_query_range(&streams, "org", "user", StreamType::EnrichmentTables);
        assert_eq!(hours.await, 0);
    }
}
