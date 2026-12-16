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

//! Which linked alerts the caller of a request may read. An alert the caller may not read stays
//! in the response as a link, without its name, its switch or its last run.

use std::collections::BTreeSet;

/// Answers for one caller which alerts that caller may read; the API layer holds the rule.
#[async_trait::async_trait]
pub trait AlertReader: Send + Sync {
    /// Those of `alert_ids` the caller may read, judged in one batch; an authorization outage
    /// stays downcastable to `AuthzUnavailable`, so the route answers 503, not 500.
    async fn readable(
        &self,
        org: &str,
        alert_ids: Vec<String>,
    ) -> Result<BTreeSet<String>, anyhow::Error>;
}
