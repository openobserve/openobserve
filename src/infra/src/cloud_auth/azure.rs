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

use zeroize::Zeroizing;

use super::{Error, Network, Transport, exchange};

/// The Azure cloud whose sign-in authority issues the token.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cloud {
    Public,
    UsGov,
    China,
}

impl Cloud {
    pub const fn authority(self) -> &'static str {
        match self {
            Self::Public => "https://login.microsoftonline.com",
            Self::UsGov => "https://login.microsoftonline.us",
            Self::China => "https://login.chinacloudapi.cn",
        }
    }
}

/// A client-credentials access token for `scope`.
pub async fn client_credentials_token(
    cloud: Cloud,
    tenant: &str,
    client_id: &str,
    secret: &str,
    scope: &str,
) -> Result<Zeroizing<String>, Error> {
    client_credentials_token_via(&Network, cloud, tenant, client_id, secret, scope).await
}

/// [`client_credentials_token`] over `transport`.
pub async fn client_credentials_token_via(
    transport: &dyn Transport,
    cloud: Cloud,
    tenant: &str,
    client_id: &str,
    secret: &str,
    scope: &str,
) -> Result<Zeroizing<String>, Error> {
    if !is_tenant(tenant) || client_id.is_empty() || secret.is_empty() {
        return Err(Error::Invalid);
    }
    let url = format!("{}/{tenant}/oauth2/v2.0/token", cloud.authority());
    exchange(
        transport,
        &url,
        &[
            ("grant_type", "client_credentials"),
            ("client_id", client_id),
            ("client_secret", secret),
            ("scope", scope),
        ],
    )
    .await
}

/// A GUID or a domain: the tenant is a path segment of the sign-in URL.
pub fn is_tenant(value: &str) -> bool {
    is_guid(value) || (value.len() <= 253 && value.contains('.') && value.split('.').all(is_label))
}

pub fn is_guid(value: &str) -> bool {
    let mut segments = value.split('-');
    [8, 4, 4, 4, 12].into_iter().all(|size| {
        segments.next().is_some_and(|segment| {
            segment.len() == size && segment.bytes().all(|b| b.is_ascii_hexdigit())
        })
    }) && segments.next().is_none()
}

fn is_label(value: &str) -> bool {
    (1..=63).contains(&value.len())
        && !value.starts_with('-')
        && !value.ends_with('-')
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

#[cfg(test)]
mod tests {
    use std::collections::{HashMap, HashSet};

    use async_trait::async_trait;
    use parking_lot::Mutex;
    use reqwest::{Request, StatusCode};
    use url::form_urlencoded;

    use super::*;
    use crate::cloud_auth::Response;

    const TENANT: &str = "72f988bf-86f1-41af-91ab-2d7cd011db47";
    const MARKETPLACE_SCOPE: &str = "20e940b3-4c77-4b0b-9a53-9e16a1b010a7/.default";

    #[derive(Default)]
    struct Recorder(Mutex<Vec<Request>>);

    #[async_trait]
    impl Transport for Recorder {
        async fn send(&self, request: Request) -> Result<Response, Error> {
            self.0.lock().push(request);
            Ok(Response {
                status: StatusCode::OK,
                body: Zeroizing::new(br#"{"access_token":"token-1"}"#.to_vec()),
            })
        }
    }

    fn form(request: &Request) -> HashMap<String, String> {
        let body = request.body().and_then(reqwest::Body::as_bytes).unwrap();
        form_urlencoded::parse(body).into_owned().collect()
    }

    /// The billing token request before it moved here, built exactly as billing built it.
    fn billing_request_before() -> Request {
        let mut hm = HashMap::new();
        hm.insert("grant_type", "client_credentials");
        hm.insert("client_id", "client-1");
        hm.insert("client_secret", "billing-secret");
        hm.insert("scope", MARKETPLACE_SCOPE);
        reqwest::Client::new()
            .post(format!(
                "https://login.microsoftonline.com/{TENANT}/oauth2/v2.0/token"
            ))
            .header("content-type", "application/x-www-form-urlencoded")
            .form(&hm)
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn the_billing_token_request_is_unchanged_on_the_wire() {
        let recorder = Recorder::default();
        let token = client_credentials_token_via(
            &recorder,
            Cloud::Public,
            TENANT,
            "client-1",
            "billing-secret",
            MARKETPLACE_SCOPE,
        )
        .await
        .unwrap();
        assert_eq!(token.as_str(), "token-1");
        let sent = recorder.0.lock().pop().unwrap();
        let before = billing_request_before();
        assert_eq!(sent.method(), before.method());
        assert_eq!(sent.url(), before.url());
        let content_type = |r: &Request| r.headers()["content-type"].clone();
        assert_eq!(content_type(&sent), content_type(&before));
        assert_eq!(form(&sent), form(&before));
        let fields: HashSet<_> = form(&sent).into_keys().collect();
        assert_eq!(fields.len(), 4);
    }

    #[tokio::test]
    async fn a_tenant_that_could_change_the_sign_in_path_is_refused_unsent() {
        let recorder = Recorder::default();
        for tenant in ["", "../evil", "a/b", "contoso", "x.evil.com/../"] {
            let result =
                client_credentials_token_via(&recorder, Cloud::Public, tenant, "c", "s", "x").await;
            assert_eq!(result.err(), Some(Error::Invalid), "{tenant}");
        }
        assert!(recorder.0.lock().is_empty());
        for cloud in [Cloud::UsGov, Cloud::China] {
            client_credentials_token_via(
                &recorder,
                cloud,
                "contoso.onmicrosoft.com",
                "c",
                "s",
                "x",
            )
            .await
            .unwrap();
        }
        let hosts: Vec<_> = recorder
            .0
            .lock()
            .iter()
            .map(|r| r.url().host_str().unwrap().to_owned())
            .collect();
        assert_eq!(
            hosts,
            ["login.microsoftonline.us", "login.chinacloudapi.cn"]
        );
    }
}
