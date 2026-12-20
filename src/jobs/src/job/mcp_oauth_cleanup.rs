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

//! Deletes this region's spent MCP OAuth codes and tokens, dead grants and outlived cut-offs.
//! Not scheduler work: every region runs it, and the region's lease picks one compactor a pass.

use config::{cluster::LOCAL_NODE, spawn_pausable_job, utils::time::now_micros};
use infra::mcp_oauth::cleanup::{self, CLEANUP_INTERVAL_SECS, Report};

const INTERVAL_SECS: i64 = CLEANUP_INTERVAL_SECS as i64;

/// Runs on compactors; its deletes stay in this region and never go through the queue.
pub fn run() {
    if !LOCAL_NODE.is_compactor() {
        return;
    }
    spawn_pausable_job!("mcp_oauth_cleanup", INTERVAL_SECS, {
        let region = openobserve_core::mcp_oauth::keys::region();
        tick(&region, &LOCAL_NODE.uuid, now_micros()).await;
    });
}

/// One pass, or `None` when another node of the region holds the lease or the pass failed.
async fn tick(region: &str, holder: &str, now: i64) -> Option<Report> {
    match cleanup::run_once(region, holder, now).await {
        Ok(Some(report)) => {
            if report.deleted > 0 || report.lease_lost {
                log::info!("[MCP_OAUTH] cleanup in {region}: {report:?}");
            }
            Some(report)
        }
        Ok(None) => None,
        Err(e) => {
            log::error!("[MCP_OAUTH] cleanup in {region} failed: {e}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use bytes::Bytes;
    use config::{metrics::mcp_oauth::MCP_OAUTH_CLEANUP_DELETED_TOTAL, utils::rand::random_hex};
    use infra::{db::get_db, mcp_oauth::cleanup::Kind};

    use super::*;

    const DAY_MICROS: i64 = 86_400_000_000;

    fn deleted_total() -> u64 {
        [Kind::Code, Kind::Refresh, Kind::Grant, Kind::NotBefore]
            .into_iter()
            .map(|kind| {
                MCP_OAUTH_CLEANUP_DELETED_TOTAL
                    .with_label_values(&[kind.as_str()])
                    .get()
            })
            .sum()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 3)]
    async fn cleanup_runs_once_per_region() {
        infra::db::create_table().await.unwrap();
        let run = random_hex(6);
        let now = now_micros();
        let outlived = format!("/mcp_policy/org_{run}/not_before/u_01");
        let at = Bytes::from(format!(r#"{{"at":{}}}"#, now - 181 * DAY_MICROS));
        let db = get_db().await;
        db.put(&outlived, at, false, None).await.unwrap();
        let before = deleted_total();

        let (r1, r2) = (format!("r1_{run}"), format!("r2_{run}"));
        let (a, b, c) = tokio::join!(
            tick(&r1, "a", now),
            tick(&r1, "b", now),
            tick(&r2, "c", now)
        );
        assert_eq!(
            usize::from(a.is_some()) + usize::from(b.is_some()),
            1,
            "one pass in r1"
        );
        assert!(c.is_some(), "r2 takes its own lease");
        let deleted: usize = [a, b, c].into_iter().flatten().map(|r| r.deleted).sum();
        assert!(db.get_if_exists(&outlived).await.unwrap().is_none());
        assert!(deleted >= 1);
        assert_eq!(
            deleted_total() - before,
            deleted as u64,
            "every delete is counted"
        );
    }
}
