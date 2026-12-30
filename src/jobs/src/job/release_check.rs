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

use std::time::Duration;

use db::metas::latest_release::{self, ReleaseUpdate};
use serde::Deserialize;
use tokio::time;

const STARTUP_DELAY_SECS: u64 = 10;
const MIN_INTERVAL_SECS: u64 = 3600;
const CONNECT_TIMEOUT_SECS: u64 = 5;
const REQUEST_TIMEOUT_SECS: u64 = 10;

#[derive(Debug, Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
}

/// Checks for a newer OpenObserve release once per interval; failures never affect server
/// operation.
pub async fn run() {
    #[cfg(feature = "cloud")]
    return;

    #[cfg(not(feature = "cloud"))]
    {
        let cfg = config::get_config();
        if !cfg.common.update_check_enabled || cfg.common.update_check_url.trim().is_empty() {
            return;
        }
        let Ok(client) = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(CONNECT_TIMEOUT_SECS))
            .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
            .user_agent(format!("openobserve/{}", config::VERSION))
            .build()
        else {
            log::debug!("[UPDATE_CHECK] failed to build HTTP client");
            return;
        };

        time::sleep(Duration::from_secs(STARTUP_DELAY_SECS)).await;
        let interval_secs = cfg.common.update_check_interval_secs.max(MIN_INTERVAL_SECS);
        let mut interval = time::interval(Duration::from_secs(interval_secs));
        loop {
            interval.tick().await;
            check_once(&client, cfg.common.update_check_url.trim()).await;
        }
    }
}

async fn check_once(client: &reqwest::Client, url: &str) {
    let body = match fetch_release_body(client, url).await {
        Ok(b) => b,
        Err(e) => {
            log::debug!("[UPDATE_CHECK] release check failed: {e}");
            return;
        }
    };
    let Some(update) = parse_release_response(&body) else {
        log::debug!("[UPDATE_CHECK] ignoring release response from {url}");
        return;
    };
    if let Err(e) = latest_release::set(&update).await {
        log::debug!("[UPDATE_CHECK] failed to store latest release: {e}");
    }
}

async fn fetch_release_body(client: &reqwest::Client, url: &str) -> Result<String, reqwest::Error> {
    client
        .get(url)
        .send()
        .await?
        .error_for_status()?
        .text()
        .await
}

fn parse_release_response(body: &str) -> Option<ReleaseUpdate> {
    let release: GithubRelease = serde_json::from_str(body).ok()?;
    if release.draft || release.prerelease {
        return None;
    }
    let version = release.tag_name.trim().to_string();
    let url = release.html_url.trim().to_string();
    if version.is_empty() || (!url.starts_with("https://") && !url.starts_with("http://")) {
        return None;
    }
    Some(ReleaseUpdate {
        latest_version: version,
        release_url: url,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stable_release() {
        let body = r#"{
            "tag_name": "v0.94.0",
            "html_url": "https://github.com/openobserve/openobserve/releases/tag/v0.94.0",
            "draft": false,
            "prerelease": false
        }"#;
        let parsed = parse_release_response(body).unwrap();
        assert_eq!(parsed.latest_version, "v0.94.0");
        assert_eq!(
            parsed.release_url,
            "https://github.com/openobserve/openobserve/releases/tag/v0.94.0"
        );
    }

    #[test]
    fn rejects_draft_prerelease_and_unsafe_urls() {
        let draft = r#"{"tag_name":"v0.94.0","html_url":"https://example.com","draft":true}"#;
        let pre =
            r#"{"tag_name":"v0.94.0-rc1","html_url":"https://example.com","prerelease":true}"#;
        let bad_url = r#"{"tag_name":"v0.94.0","html_url":"javascript:alert(1)"}"#;
        let empty = r#"{"tag_name":"","html_url":"https://example.com"}"#;
        assert!(parse_release_response(draft).is_none());
        assert!(parse_release_response(pre).is_none());
        assert!(parse_release_response(bad_url).is_none());
        assert!(parse_release_response(empty).is_none());
        assert!(parse_release_response("not json").is_none());
    }
}
