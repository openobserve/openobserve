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

use crate as db;

pub const OFFSET_KEY: &str = "/compact/stream_stats/offset";

/// Leaves the offset at zero with no owner, so the next scan reads the whole file list again.
pub async fn reset_offset() -> Result<(), anyhow::Error> {
    Ok(db::put(OFFSET_KEY, "0".into(), db::NO_NEED_WATCH, None).await?)
}
