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

use std::sync::OnceLock;

use config::utils::{
    delegation::{self, CLIENT_ID_FAMILY, Keys},
    json,
    rand::random_hex,
};
use infra::mcp_oauth::grant::AppClass;
use serde::{Deserialize, Serialize};

use super::{
    names,
    redirect::{self, Redirect},
};

pub const MAX_REDIRECTS: usize = 5;
pub const MAX_REDIRECT_BYTES: usize = 2 * 1024;
const CLIENT_ID_VERSION: u8 = 1;
const GRANT_TYPES: [&str; 2] = ["authorization_code", "refresh_token"];
const NONCE_BYTES: usize = 16;

/// Keys that once signed client IDs and verify nothing else, loaded with the signing keys.
static RETIRED_KEYS: OnceLock<Vec<Keys>> = OnceLock::new();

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

/// RFC 7591 metadata is a JSON object; the derived parser would also fill fields from an array.
pub fn parse_request(body: &[u8]) -> Option<RegisterRequest> {
    let value: json::Value = json::from_slice(body).ok()?;
    value.is_object().then(|| json::from_value(value).ok())?
}

/// `now` is Unix seconds, the RFC 7591 unit of `client_id_issued_at`.
pub fn register(
    keys: &Keys,
    request: &RegisterRequest,
    now: i64,
) -> Result<Registered, RegisterError> {
    let set = redirect::parse_set(&request.redirect_uris)
        .filter(|set| {
            redirects_fit(&request.redirect_uris) && loopback_set(&request.redirect_uris, set)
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

/// Checked on new input only: a client ID already issued keeps working whatever its length.
pub fn redirects_fit(uris: &[String]) -> bool {
    uris.iter().all(|uri| uri.len() <= MAX_REDIRECT_BYTES)
}

/// The claims of a client ID this region signed, with its redirects re-checked. A leaked retired
/// key could sign anything, so its IDs must pass the name and loopback rules every ID always met.
pub fn open_client_id(keys: &Keys, client_id: &str) -> Option<(ClientIdClaims, Vec<Redirect>)> {
    let retired = RETIRED_KEYS.get().map_or(&[][..], Vec::as_slice);
    open_with(keys, retired, client_id)
}

/// Set once: a node reads its keys from the environment, so new ones need a restart.
pub fn set_retired_keys(retired: Vec<Keys>) {
    let _ = RETIRED_KEYS.set(retired);
}

fn open_with(
    keys: &Keys,
    retired: &[Keys],
    client_id: &str,
) -> Option<(ClientIdClaims, Vec<Redirect>)> {
    let open = |keys| delegation::open::<ClientIdClaims>(&CLIENT_ID_FAMILY, keys, client_id).ok();
    let claims = open(keys).or_else(|| {
        let claims = retired.iter().find_map(open)?;
        let set = redirect::parse_set(&claims.redirect_uris)?;
        (names::check(&claims.client_name).is_some() && loopback_set(&claims.redirect_uris, &set))
            .then_some(claims)
    })?;
    if claims.v != CLIENT_ID_VERSION {
        return None;
    }
    let set = redirect::parse_set(&claims.redirect_uris)?;
    Some((claims, set))
}

fn loopback_set(uris: &[String], set: &[Redirect]) -> bool {
    (1..=MAX_REDIRECTS).contains(&uris.len()) && set.iter().all(|r| r.class() == AppClass::Local)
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
        let long = format!("http://localhost/{}", "a".repeat(2048));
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
            ("over 2 KiB", request(&[&long]), Some(BadRedirect)),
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
        let array = br#"[["http://localhost/cb"],"Cursor"]"#;
        assert!(
            parse_request(array).is_none(),
            "a JSON array body is refused"
        );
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
        let retired = [other.clone(), keys.clone()];
        let id = register(&keys, &request(&["http://localhost/cb"]), 1)
            .unwrap()
            .client_id;
        let claims = open_client_id(&keys, &id).unwrap().0;
        let forge = |change: fn(&mut ClientIdClaims)| {
            let mut claims = claims.clone();
            change(&mut claims);
            delegation::seal(&CLIENT_ID_FAMILY, &keys, &claims)
        };
        let reserved = forge(|c| c.client_name = "OpenObserve".into());
        let web = forge(|c| c.redirect_uris = vec!["https://app.example.com/cb".into()]);
        let oversized =
            forge(|c| c.redirect_uris = vec![format!("http://localhost/{}", "a".repeat(2048))]);
        for (name, current, retired, id, opens) in [
            ("another region's key", &other, &[][..], &id, false),
            ("a retired key", &other, &retired, &id, true),
            (
                "a reserved name under it",
                &other,
                &retired,
                &reserved,
                false,
            ),
            ("a web redirect under it", &other, &retired, &web, false),
            (
                "a redirect over 2 KiB under it",
                &other,
                &retired,
                &oversized,
                true,
            ),
            (
                "a web redirect under the current key",
                &keys,
                &[][..],
                &web,
                true,
            ),
        ] {
            assert_eq!(open_with(current, retired, id).is_some(), opens, "{name}");
        }
    }
}
