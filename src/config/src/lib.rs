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

#![feature(macro_metavar_expr_concat)]

pub mod axum;
pub mod cluster;
pub mod config;
pub mod config_path_manager;
pub mod datafusion;
pub mod grpc_limits;
pub mod ider;
pub mod meta;
pub mod metrics;
pub mod prebuilt_ai_toolsets;
pub mod prebuilt_loader;
pub mod router;
pub mod stats;
pub mod tantivy;
pub mod utils;

pub use config::*;

pub async fn init() -> Result<(), anyhow::Error> {
    // init ider
    ider::init();
    // init metrics
    metrics::init();
    utils::ssrf_guard::init_allowlist();

    // initialize chrome launch options, so that if chrome download is
    // needed, it will happen now and not during serving report API
    if cluster::LOCAL_NODE.is_scheduler() {
        let _ = get_chrome_launch_options().await;
    }
    Ok(())
}
