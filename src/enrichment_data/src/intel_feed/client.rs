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

//! The feed client: strict SSRF guard plus the feed allowlist, same-origin redirects, limits.

use std::time::Duration;

use config::utils::ssrf_guard::{FeedOrigins, SsrfGuard, build_feed_client, find_ssrf_refusal};
use o2_enterprise::enterprise::security::intel::feeds::{
    connectors::{FeedRequest, Method},
    secrets::Credential,
};
use reqwest::header::{ACCEPT, CONTENT_TYPE};

/// Largest response one request may read.
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const DATE_ADDED_LAST: &str = "x-taxii-date-added-last";

/// One response, read in full within the limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fetched {
    pub url: String,
    pub body: Vec<u8>,
    pub date_added_last: Option<String>,
}

/// How a sync reaches its source; tests serve recorded answers instead.
pub trait Fetch: Sync {
    fn fetch(
        &self,
        request: &FeedRequest,
    ) -> impl std::future::Future<Output = Result<Fetched, String>> + Send;
}

/// The real client; its errors never hold the credential.
pub struct HttpFetch {
    client: reqwest::Client,
    origins: &'static FeedOrigins,
    credential: Option<Credential>,
}

impl HttpFetch {
    pub fn new(credential: Option<Credential>) -> Result<Self, String> {
        Self::with_origins(credential, FeedOrigins::configured())
    }

    pub fn with_origins(
        credential: Option<Credential>,
        origins: &'static FeedOrigins,
    ) -> Result<Self, String> {
        let builder = reqwest::Client::builder().timeout(REQUEST_TIMEOUT);
        let client = build_feed_client(builder, origins)
            .map_err(|e| format!("the feed client could not be built: {e}"))?;
        Ok(Self {
            client,
            origins,
            credential,
        })
    }

    async fn send(&self, request: &FeedRequest) -> Result<Fetched, String> {
        let url = reqwest::Url::parse(&request.url).map_err(|e| format!("invalid URL: {e}"))?;
        SsrfGuard::validate_feed_url_async(&request.url, self.origins).await?;
        let mut builder = match request.method {
            Method::Get => self.client.get(url.clone()),
            Method::Post => self.client.post(url.clone()),
        }
        .header(ACCEPT, request.accept);
        if let Some(body) = &request.body {
            builder = builder
                .header(CONTENT_TYPE, "application/json")
                .body(body.clone());
        }
        if let Some(credential) = &self.credential {
            let value = credential.for_url(&url).ok_or_else(|| {
                format!(
                    "refused to send the feed's credential to {}, another origin",
                    url.origin().ascii_serialization()
                )
            })?;
            builder = builder.header(credential.header.clone(), value.clone());
        }
        let mut response = builder.send().await.map_err(|e| sent_error(&e))?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!(
                "{} answered {status}",
                url.origin().ascii_serialization()
            ));
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE_BYTES as u64)
        {
            return Err(too_large());
        }
        let date_added_last = response
            .headers()
            .get(DATE_ADDED_LAST)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let answered = response.url().to_string();
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|e| sent_error(&e))? {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(too_large());
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Fetched {
            url: answered,
            body,
            date_added_last,
        })
    }
}

impl Fetch for HttpFetch {
    async fn fetch(&self, request: &FeedRequest) -> Result<Fetched, String> {
        let result = self.send(request).await;
        match &self.credential {
            Some(credential) => result.map_err(|e| credential.redactor.redact(&e)),
            None => result,
        }
    }
}

fn sent_error(error: &reqwest::Error) -> String {
    if let Some(refusal) = find_ssrf_refusal(error) {
        return refusal.to_string();
    }
    if error.is_timeout() {
        return format!(
            "the source did not answer within {}s",
            REQUEST_TIMEOUT.as_secs()
        );
    }
    format!("the request failed: {error}")
}

fn too_large() -> String {
    format!(
        "the answer passed the {} MiB limit",
        MAX_RESPONSE_BYTES / 1024 / 1024
    )
}
