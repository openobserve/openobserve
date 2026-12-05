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

use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::{
        search::{Request, SearchEventType},
        sql::{OrderBy, TableReferenceExt},
        stream::StreamType,
    },
};

/// What one parse of a streaming search's SQL decides for all its partitions and cached steps.
pub(crate) struct SearchPlan {
    /// In FROM order; recorded in usage rows and read for the max query range.
    pub(crate) stream_names: Vec<String>,
    pub(crate) scan_order: OrderBy,
}

impl SearchPlan {
    /// Parses `req`'s SQL once and fills in its search type, size and histogram interval.
    pub(crate) async fn build(
        req: &mut Request,
        org_id: &str,
        stream_type: StreamType,
        probe_truncation: bool,
    ) -> Result<Self, infra::errors::Error> {
        let search_type = *req.search_type.get_or_insert(SearchEventType::Other);
        let sql = crate::sql::Sql::new(
            &req.query.clone().try_into()?,
            org_id,
            stream_type,
            Some(search_type),
        )
        .await?;
        // Read over the full range, so every partition clone buckets on the same interval.
        if let Some(interval) = sql.histogram_interval {
            req.query.histogram_interval = interval;
        }
        let default_limit = get_config().limit.query_default_limit;
        match sql.limit {
            n if n > 0 => req.query.size = n,
            n if probe_truncation => {
                if let Some(cap) = truncation_cap(n, default_limit) {
                    req.query.size = cap as i64 + 1;
                }
            }
            0 => req.query.size = default_limit,
            _ => {}
        }
        Ok(Self {
            stream_names: sql.stream_names.iter().map(|s| s.stream_name()).collect(),
            scan_order: sql.order_by.first().map(|v| v.1).unwrap_or_default(),
        })
    }
}

/// The default limit a query with no SQL LIMIT and a capped size is truncated to.
pub(crate) fn truncation_cap(sql_limit: i64, default_limit: i64) -> Option<usize> {
    (sql_limit <= 0 && sql_limit > QUERY_WITH_NO_LIMIT && default_limit > 0)
        .then_some(default_limit as usize)
}

#[cfg(test)]
mod tests {
    use super::truncation_cap;

    #[test]
    fn truncation_cap_applies_only_without_limit_and_without_unlimited_size() {
        assert_eq!(truncation_cap(0, 100), Some(100));
        assert_eq!(truncation_cap(-1, 100), Some(100));
        assert_eq!(truncation_cap(config::QUERY_WITH_NO_LIMIT, 100), None);
        assert_eq!(truncation_cap(25, 100), None);
        assert_eq!(truncation_cap(0, -1), None);
    }
}
