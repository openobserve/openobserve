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

//! Cloud sign-in with explicit credentials; the node's own AWS identity signs only STS calls
//! (assume a role, read its own ARN), so no provider client inherits it.

pub mod aws;
pub mod azure;
#[cfg(any(test, feature = "test-utils"))]
pub mod fake_sts;
pub mod gcp;

use std::{sync::LazyLock, time::Duration};

use async_trait::async_trait;
use config::utils::ssrf_guard::{self, RedirectMode};
use reqwest::{Method, Request, StatusCode, header};
use serde::de::DeserializeOwned;
use url::{Url, form_urlencoded};
use zeroize::Zeroizing;

pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
pub const TOTAL_TIMEOUT: Duration = Duration::from_secs(10);
pub const MAX_RESPONSE_BYTES: usize = 1024 * 1024;

static CLIENT: LazyLock<Option<reqwest::Client>> = LazyLock::new(|| {
    let builder = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(TOTAL_TIMEOUT)
        .retry(reqwest::retry::never());
    ssrf_guard::build_secret_bearing_client(builder, RedirectMode::Deny)
        .inspect_err(|e| log::error!("cloud_auth: building the HTTP client failed: {e}"))
        .ok()
});

/// Why a cloud call failed; never carries a provider body.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("provider answered {0}")]
    Status(StatusCode),
    #[error("provider unreachable")]
    Unavailable,
    #[error("unusable credential, config or reply")]
    Invalid,
}

/// A provider reply. The body is read only for a 2xx status.
pub struct Response {
    pub status: StatusCode,
    pub body: Zeroizing<Vec<u8>>,
}

/// Sends one request; tests swap in fakes that record every call.
#[async_trait]
pub trait Transport: Send + Sync {
    async fn send(&self, request: Request) -> Result<Response, Error>;
}

/// The secret-bearing client: redirects denied, one attempt, bounded time and size.
pub struct Network;

#[async_trait]
impl Transport for Network {
    async fn send(&self, request: Request) -> Result<Response, Error> {
        let client = CLIENT.as_ref().ok_or(Error::Unavailable)?;
        let mut response = client
            .execute(request)
            .await
            .map_err(|_| Error::Unavailable)?;
        let status = response.status();
        let mut body = Zeroizing::new(Vec::new());
        if !status.is_success() {
            return Ok(Response { status, body });
        }
        while let Some(chunk) = response.chunk().await.map_err(|_| Error::Unavailable)? {
            if body.len() + chunk.len() > MAX_RESPONSE_BYTES {
                return Err(Error::Invalid);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(Response { status, body })
    }
}

/// A form-encoded POST, as OAuth token endpoints take it.
pub fn form_post(url: &str, pairs: &[(&str, &str)]) -> Result<Request, Error> {
    let mut request = Request::new(Method::POST, parse_url(url)?);
    request.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/x-www-form-urlencoded"),
    );
    let body = Zeroizing::new(
        form_urlencoded::Serializer::new(String::new())
            .extend_pairs(pairs.iter().copied())
            .finish(),
    );
    *request.body_mut() = Some(body.as_bytes().to_vec().into());
    Ok(request)
}

/// A GET carrying `token` as a sensitive bearer header.
pub fn bearer_get(url: &str, token: &str) -> Result<Request, Error> {
    let mut request = Request::new(Method::GET, parse_url(url)?);
    let value = Zeroizing::new(format!("Bearer {token}"));
    let mut authorization = header::HeaderValue::from_str(&value).map_err(|_| Error::Invalid)?;
    authorization.set_sensitive(true);
    request
        .headers_mut()
        .insert(header::AUTHORIZATION, authorization);
    Ok(request)
}

/// The JSON of a reply; a non-2xx is returned as its status, its body unread.
pub fn json_body<T: DeserializeOwned>(response: &Response) -> Result<T, Error> {
    if !response.status.is_success() {
        return Err(Error::Status(response.status));
    }
    serde_json::from_slice(&response.body).map_err(|_| Error::Invalid)
}

fn parse_url(url: &str) -> Result<Url, Error> {
    Url::parse(url).map_err(|_| Error::Invalid)
}

/// The `access_token` of an OAuth token reply.
async fn exchange(
    transport: &dyn Transport,
    url: &str,
    pairs: &[(&str, &str)],
) -> Result<Zeroizing<String>, Error> {
    #[derive(serde::Deserialize)]
    struct TokenResponse {
        access_token: String,
    }
    let response = transport.send(form_post(url, pairs)?).await?;
    let token: TokenResponse = json_body(&response)?;
    let token = Zeroizing::new(token.access_token);
    if token.is_empty() {
        return Err(Error::Invalid);
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Replies(&'static [u8]);

    #[async_trait]
    impl Transport for Replies {
        async fn send(&self, _: Request) -> Result<Response, Error> {
            Ok(Response {
                status: StatusCode::OK,
                body: Zeroizing::new(self.0.to_vec()),
            })
        }
    }

    #[tokio::test]
    async fn an_empty_access_token_is_invalid() {
        let url = "https://login.example.com/token";
        for body in [br#"{"access_token":""}"#.as_slice(), br#"{"token":"t"}"#] {
            assert_eq!(
                exchange(&Replies(body), url, &[]).await.err(),
                Some(Error::Invalid)
            );
        }
        let token = exchange(&Replies(br#"{"access_token":"t"}"#), url, &[]).await;
        assert_eq!(token.unwrap().as_str(), "t");
    }

    #[test]
    fn a_non_success_reply_is_its_status_and_the_body_is_not_parsed() {
        let response = Response {
            status: StatusCode::FORBIDDEN,
            body: Zeroizing::new(br#"{"access_token":"leak"}"#.to_vec()),
        };
        assert_eq!(
            json_body::<serde_json::Value>(&response).err(),
            Some(Error::Status(StatusCode::FORBIDDEN))
        );
    }
}
