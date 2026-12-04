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

//! Open registration (`POST /oauth/register`): loopback clients only, answered with a signed,
//! stateless `o2dc.` client ID that nothing stores.

use config::utils::{
    delegation::{self, CLIENT_ID_FAMILY, Keys},
    rand::random_hex,
};
use infra::mcp_oauth::grant::AppClass;
use serde::{Deserialize, Serialize};

use super::{
    names,
    redirect::{self, Redirect},
};

pub const MAX_REDIRECTS: usize = 5;
const CLIENT_ID_VERSION: u8 = 1;
const GRANT_TYPES: [&str; 2] = ["authorization_code", "refresh_token"];
const NONCE_BYTES: usize = 16;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct RegisterRequest {
    #[serde(default)]
    pub redirect_uris: Vec<String>,
    #[serde(default)]
    pub client_name: Option<String>,
    #[serde(default)]
    pub grant_types: Option<Vec<String>>,
    #[serde(default)]
    pub response_types: Option<Vec<String>>,
    #[serde(default)]
    pub token_endpoint_auth_method: Option<String>,
}

/// What an `o2dc.` client ID carries; the nonce gives every install its own ID.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientIdClaims {
    pub v: u8,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub client_id_issued_at: i64,
    pub nonce: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Registered {
    pub client_id: String,
    pub client_id_issued_at: i64,
    pub client_name: String,
    pub redirect_uris: Vec<String>,
    pub grant_types: Vec<String>,
    pub token_endpoint_auth_method: &'static str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegisterError {
    InvalidRedirectUri,
    InvalidClientMetadata,
}

impl RegisterError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidRedirectUri => "invalid_redirect_uri",
            Self::InvalidClientMetadata => "invalid_client_metadata",
        }
    }
}

/// `now` is Unix seconds, the RFC 7591 unit of `client_id_issued_at`.
pub fn register(
    keys: &Keys,
    request: &RegisterRequest,
    now: i64,
) -> Result<Registered, RegisterError> {
    let count = request.redirect_uris.len();
    let set = redirect::parse_set(&request.redirect_uris)
        .filter(|set| {
            (1..=MAX_REDIRECTS).contains(&count) && set.iter().all(|r| r.class() == AppClass::Local)
        })
        .ok_or(RegisterError::InvalidRedirectUri)?;
    let grant_types = match &request.grant_types {
        None => GRANT_TYPES.map(str::to_string).to_vec(),
        Some(types) => types.clone(),
    };
    let metadata_ok = grant_types
        .iter()
        .all(|t| GRANT_TYPES.contains(&t.as_str()))
        && grant_types.iter().any(|t| t == GRANT_TYPES[0])
        && request
            .response_types
            .as_ref()
            .is_none_or(|types| types.iter().all(|t| t == "code"))
        && request
            .token_endpoint_auth_method
            .as_deref()
            .is_none_or(|method| method == "none");
    let client_name = request
        .client_name
        .as_deref()
        .and_then(names::check)
        .filter(|_| metadata_ok)
        .ok_or(RegisterError::InvalidClientMetadata)?;
    let claims = ClientIdClaims {
        v: CLIENT_ID_VERSION,
        client_name,
        redirect_uris: set.iter().map(|r| r.as_str().to_string()).collect(),
        client_id_issued_at: now,
        nonce: random_hex(NONCE_BYTES),
    };
    Ok(Registered {
        client_id: delegation::seal(&CLIENT_ID_FAMILY, keys, &claims),
        client_id_issued_at: now,
        client_name: claims.client_name,
        redirect_uris: claims.redirect_uris,
        grant_types,
        token_endpoint_auth_method: "none",
    })
}

/// The claims of a client ID this region signed, with its redirects re-checked.
pub fn open_client_id(keys: &Keys, client_id: &str) -> Option<(ClientIdClaims, Vec<Redirect>)> {
    let claims: ClientIdClaims = delegation::open(&CLIENT_ID_FAMILY, keys, client_id).ok()?;
    if claims.v != CLIENT_ID_VERSION {
        return None;
    }
    let set = redirect::parse_set(&claims.redirect_uris)?;
    Some((claims, set))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_oauth::test_support::keys;

    fn request(redirects: &[&str]) -> RegisterRequest {
        RegisterRequest {
            redirect_uris: redirects.iter().map(|r| r.to_string()).collect(),
            client_name: Some("Cursor".to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn register_outcomes() {
        use RegisterError::{InvalidClientMetadata as BadMeta, InvalidRedirectUri as BadRedirect};
        let six: Vec<String> = (0..6)
            .map(|port| format!("http://127.0.0.1:{port}/cb"))
            .collect();
        let with = |change: fn(&mut RegisterRequest)| {
            let mut req = request(&["http://localhost/cb"]);
            change(&mut req);
            req
        };
        let cases: Vec<(&str, RegisterRequest, Option<RegisterError>)> = vec![
            (
                "loopback",
                request(&["http://localhost/cb", "http://[::1]:9/cb"]),
                None,
            ),
            (
                "https",
                request(&["https://app.example.com/cb"]),
                Some(BadRedirect),
            ),
            (
                "custom scheme",
                request(&["cursor://cb"]),
                Some(BadRedirect),
            ),
            ("none", request(&[]), Some(BadRedirect)),
            (
                "six",
                RegisterRequest {
                    redirect_uris: six,
                    ..request(&[])
                },
                Some(BadRedirect),
            ),
            (
                "device code",
                with(|r| {
                    r.grant_types =
                        Some(vec!["urn:ietf:params:oauth:grant-type:device_code".into()])
                }),
                Some(BadMeta),
            ),
            (
                "secret",
                with(|r| r.token_endpoint_auth_method = Some("client_secret_post".into())),
                Some(BadMeta),
            ),
            (
                "implicit",
                with(|r| r.response_types = Some(vec!["token".into()])),
                Some(BadMeta),
            ),
            (
                "reserved name",
                with(|r| r.client_name = Some("OpenObserve".into())),
                Some(BadMeta),
            ),
            ("no name", with(|r| r.client_name = None), Some(BadMeta)),
        ];
        let keys = keys();
        for (name, req, want) in cases {
            let got = register(&keys, &req, 1_800_000_000);
            assert_eq!(got.as_ref().err().copied(), want, "{name}");
            let Ok(registered) = got else { continue };
            assert_eq!(registered.token_endpoint_auth_method, "none");
            let (claims, set) = open_client_id(&keys, &registered.client_id).unwrap();
            assert_eq!(claims.redirect_uris, registered.redirect_uris, "{name}");
            assert_eq!(set.len(), 2, "{name}");
            let again = register(&keys, &req, 1_800_000_000).unwrap();
            assert_ne!(
                again.client_id, registered.client_id,
                "every install gets its own ID"
            );
        }
        let other = Keys {
            current: vec![8u8; 32],
            previous: None,
        };
        let id = register(&keys, &request(&["http://localhost/cb"]), 1)
            .unwrap()
            .client_id;
        assert!(
            open_client_id(&other, &id).is_none(),
            "another region's key"
        );
    }
}
