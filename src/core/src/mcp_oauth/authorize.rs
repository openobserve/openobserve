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

//! `GET /oauth/authorize` and the re-check `/oauth/requests` runs: who the client is, whether its
//! redirect is trusted, and the PKCE, scope and resource parameters.

use config::utils::delegation::Keys;
use infra::mcp_oauth::grant::AppClass;
use serde::{Deserialize, Serialize};
use url::Url;

use super::{
    is_blocked,
    metadata_doc::{self, ClientDocument},
    redirect::{self, Redirect},
    register, resource_org,
};

const MAX_STATE_LEN: usize = 1024;
const CHALLENGE_LEN: std::ops::RangeInclusive<usize> = 43..=128;

/// The authorize query; `/oauth/requests` posts the same fields, plus `org` from the picker.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthorizeQuery {
    pub response_type: Option<String>,
    pub client_id: Option<String>,
    pub redirect_uri: Option<String>,
    pub code_challenge: Option<String>,
    pub code_challenge_method: Option<String>,
    pub state: Option<String>,
    pub resource: Option<String>,
    pub scope: Option<String>,
    pub org: Option<String>,
    /// `full` from the consent page's Change link; only `/oauth/requests` reads it.
    pub mode: Option<String>,
}

/// The trust label comes from the client-ID type (design decision 10).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Client {
    Registered {
        client_id: String,
        name: String,
        redirects: Vec<Redirect>,
    },
    Document {
        url: Url,
        domain: String,
    },
}

impl Client {
    /// An `o2dc.` ID this region signed, or a well-formed https document URL; nothing is fetched.
    pub fn identify(keys: &Keys, client_id: &str) -> Option<Self> {
        if client_id.starts_with(config::utils::delegation::CLIENT_ID_PREFIX) {
            let (claims, redirects) = register::open_client_id(keys, client_id)?;
            return Some(Self::Registered {
                client_id: client_id.to_string(),
                name: claims.client_name,
                redirects,
            });
        }
        let (url, domain) = metadata_doc::parse_client_id(client_id)?;
        Some(Self::Document { url, domain })
    }

    pub fn id(&self) -> &str {
        match self {
            Self::Registered { client_id, .. } => client_id,
            Self::Document { url, .. } => url.as_str(),
        }
    }

    /// The registrable domain the blocked list matches; open registration has none.
    pub fn domain(&self) -> &str {
        match self {
            Self::Registered { .. } => "",
            Self::Document { domain, .. } => domain,
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            Self::Registered { .. } => "unverified_local",
            Self::Document { .. } => "domain_verified",
        }
    }
}

/// The checked parameters of an authorize request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Params {
    pub code_challenge: String,
    pub state: String,
    pub resource_org: Option<String>,
    /// The client asked for `mcp_read`, so consent pre-selects read only.
    pub read_only: bool,
    /// The person asked to change a reconnect's access, which only the full screen offers.
    pub full: bool,
}

/// A request whose client and redirect are trusted and whose parameters passed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Validated {
    pub client: Client,
    pub client_name: String,
    pub redirect: Redirect,
    pub redirect_hash: String,
    pub params: Params,
}

impl Validated {
    pub fn app_class(&self) -> AppClass {
        self.redirect.class()
    }
}

/// Where `/oauth/authorize` sends the browser.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    Consent,
    ErrorPage(&'static str),
    RedirectError(String),
}

/// Until the redirect is trusted every error goes to O2's own error page, never to the client.
pub fn authorize(keys: &Keys, issuer: &str, query: &AuthorizeQuery, blocked: &[String]) -> Outcome {
    let Some(client) = query
        .client_id
        .as_deref()
        .and_then(|id| Client::identify(keys, id))
        .filter(|client| !is_blocked(client.domain(), blocked))
    else {
        return Outcome::ErrorPage("client");
    };
    let Some(requested) = query.redirect_uri.as_deref().and_then(Redirect::parse) else {
        return Outcome::ErrorPage("redirect");
    };
    let trusted = match &client {
        Client::Registered { redirects, .. } => Some(redirects.clone()),
        Client::Document { url, .. } => {
            metadata_doc::cached(url.as_str()).map(|document| document.redirect_uris)
        }
    };
    let trusted = match trusted {
        Some(set) if redirect::find(&set, &requested).is_none() => {
            return Outcome::ErrorPage("redirect");
        }
        Some(_) => true,
        None => false,
    };
    match check_params(issuer, query) {
        Ok(_) => Outcome::Consent,
        Err(error) if trusted => Outcome::RedirectError(error_location(
            &requested,
            error,
            query.state.as_deref().unwrap_or_default(),
            issuer,
        )),
        Err(_) => Outcome::ErrorPage("request"),
    }
}

/// `/oauth/requests`' re-check; a document client brings the document fetched for it.
/// Errors are the wire codes `client`, `redirect` and `request`.
pub fn validate(
    keys: &Keys,
    issuer: &str,
    query: &AuthorizeQuery,
    document: Option<&ClientDocument>,
    blocked: &[String],
) -> Result<Validated, &'static str> {
    let client = query
        .client_id
        .as_deref()
        .and_then(|id| Client::identify(keys, id))
        .filter(|client| !is_blocked(client.domain(), blocked))
        .ok_or("client")?;
    let requested = query
        .redirect_uri
        .as_deref()
        .and_then(Redirect::parse)
        .ok_or("redirect")?;
    let (name, set) = match (&client, document) {
        (
            Client::Registered {
                name, redirects, ..
            },
            _,
        ) => (name.clone(), redirects.clone()),
        (Client::Document { url, .. }, Some(document)) if document.client_id == url.as_str() => {
            (document.client_name.clone(), document.redirect_uris.clone())
        }
        (Client::Document { .. }, _) => return Err("client"),
    };
    redirect::find(&set, &requested).ok_or("redirect")?;
    let params = check_params(issuer, query).map_err(|_| "request")?;
    Ok(Validated {
        client,
        client_name: name,
        redirect: requested,
        redirect_hash: redirect::set_hash(&set),
        params,
    })
}

/// The OAuth error for the first bad parameter.
pub fn check_params(issuer: &str, query: &AuthorizeQuery) -> Result<Params, &'static str> {
    match query.response_type.as_deref() {
        Some("code") => {}
        Some(_) => return Err("unsupported_response_type"),
        None => return Err("invalid_request"),
    }
    let challenge = query
        .code_challenge
        .as_deref()
        .filter(|_| query.code_challenge_method.as_deref() == Some("S256"))
        .filter(|challenge| is_pkce_value(challenge))
        .ok_or("invalid_request")?;
    let state = query.state.clone().unwrap_or_default();
    if state.len() > MAX_STATE_LEN {
        return Err("invalid_request");
    }
    if query
        .scope
        .as_deref()
        .is_some_and(|scope| scope.split_whitespace().any(|s| !super::known_scope(s)))
    {
        return Err("invalid_scope");
    }
    let resource_org = match query.resource.as_deref() {
        None => None,
        Some(raw) => Some(resource_org(issuer, raw).ok_or("invalid_target")?),
    };
    Ok(Params {
        code_challenge: challenge.to_string(),
        state,
        resource_org,
        read_only: super::requested_access(query.scope.as_deref()) == super::ACCESS_READ,
        full: query.mode.as_deref() == Some("full"),
    })
}

/// RFC 7636's character set and length, shared by challenges and verifiers.
pub fn is_pkce_value(value: &str) -> bool {
    CHALLENGE_LEN.contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~'))
}

/// The redirect carrying an OAuth error, `state` and `iss` (RFC 9207).
pub fn error_location(redirect: &Redirect, error: &str, state: &str, issuer: &str) -> String {
    let mut url = redirect.url().clone();
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("error", error);
        if !state.is_empty() {
            pairs.append_pair("state", state);
        }
        pairs.append_pair("iss", issuer);
    }
    url.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp_oauth::{
        register::{RegisterRequest, register},
        test_support::{ISSUER, keys},
    };

    const DOC_ID: &str = "https://claude.example.ai/oauth/client.json";
    const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    fn registered() -> String {
        let req = RegisterRequest {
            redirect_uris: vec![
                "http://localhost/cb".into(),
                "http://127.0.0.1:7777/cb".into(),
            ],
            client_name: Some("Local Tool".into()),
            ..Default::default()
        };
        register(&keys(), &req, 1).unwrap().client_id
    }

    fn cache_document() {
        let body = format!(
            r#"{{"client_id":"{DOC_ID}","client_name":"Claude","redirect_uris":["http://localhost/callback","https://claude.example.ai/api/mcp/auth_callback"]}}"#
        );
        let document = metadata_doc::parse(body.as_bytes(), DOC_ID, "example.ai").unwrap();
        metadata_doc::remember(&document, std::time::Duration::from_secs(60));
    }

    fn query(client_id: &str, redirect: &str) -> AuthorizeQuery {
        AuthorizeQuery {
            response_type: Some("code".into()),
            client_id: Some(client_id.into()),
            redirect_uri: Some(redirect.into()),
            code_challenge: Some(CHALLENGE.into()),
            code_challenge_method: Some("S256".into()),
            state: Some("st".into()),
            resource: Some(format!("{ISSUER}/api/acme/mcp")),
            ..Default::default()
        }
    }

    #[test]
    fn authorize_request_outcomes() {
        use Outcome::{Consent, ErrorPage};
        cache_document();
        let id = registered();
        let blocked = vec!["blocked.example".to_string()];
        let with = |change: fn(&mut AuthorizeQuery)| {
            let mut q = query(&id, "http://localhost:51234/cb");
            change(&mut q);
            q
        };
        let error = |e: &str| {
            Outcome::RedirectError(format!(
                "http://localhost:51234/cb?error={e}&state=st&iss=https%3A%2F%2Fo2.example.com"
            ))
        };
        let cases = [
            ("loopback any port", with(|_| {}), Consent),
            (
                "ipv6 loopback",
                query(&id, "http://[::1]:9/cb"),
                ErrorPage("redirect"),
            ),
            (
                "registered port ignored",
                query(&id, "http://127.0.0.1:1/cb"),
                Consent,
            ),
            (
                "lookalike host",
                query(&id, "http://localhost.evil.com/cb"),
                ErrorPage("redirect"),
            ),
            (
                "userinfo",
                query(&id, "http://a@localhost/cb"),
                ErrorPage("redirect"),
            ),
            (
                "fragment",
                query(&id, "http://localhost/cb#x"),
                ErrorPage("redirect"),
            ),
            (
                "wildcard",
                query(&id, "http://localhost/*"),
                ErrorPage("redirect"),
            ),
            (
                "custom scheme",
                query(&id, "cursor://cb"),
                ErrorPage("redirect"),
            ),
            (
                "other path",
                query(&id, "http://localhost/other"),
                ErrorPage("redirect"),
            ),
            (
                "forged o2dc",
                query(&format!("{id}x"), "http://localhost/cb"),
                ErrorPage("client"),
            ),
            (
                "http document",
                query("http://claude.example.ai/c.json", "http://localhost/cb"),
                ErrorPage("client"),
            ),
            (
                "blocked document",
                query(
                    "https://blocked.example/c.json",
                    "https://blocked.example/cb",
                ),
                ErrorPage("client"),
            ),
            (
                "plain pkce",
                with(|q| q.code_challenge_method = Some("plain".into())),
                error("invalid_request"),
            ),
            (
                "no pkce",
                with(|q| q.code_challenge = None),
                error("invalid_request"),
            ),
            (
                "token flow",
                with(|q| q.response_type = Some("token".into())),
                error("unsupported_response_type"),
            ),
            (
                "write scope",
                with(|q| q.scope = Some("mcp_write".into())),
                error("invalid_scope"),
            ),
            (
                "other resource",
                with(|q| q.resource = Some("https://evil.example/api/acme/mcp".into())),
                error("invalid_target"),
            ),
            (
                "cached document",
                query(DOC_ID, "http://localhost:4242/callback"),
                Consent,
            ),
            (
                "not in document",
                query(DOC_ID, "https://claude.example.ai/other"),
                ErrorPage("redirect"),
            ),
            (
                "uncached document, bad pkce",
                AuthorizeQuery {
                    code_challenge: None,
                    ..query(
                        "https://new.example.org/c.json",
                        "https://new.example.org/cb",
                    )
                },
                ErrorPage("request"),
            ),
        ];
        for (name, q, want) in cases {
            assert_eq!(authorize(&keys(), ISSUER, &q, &blocked), want, "{name}");
        }
        let resource = |raw: &str| {
            check_params(
                ISSUER,
                &AuthorizeQuery {
                    resource: Some(raw.into()),
                    ..with(|_| {})
                },
            )
            .map(|p| p.resource_org)
        };
        assert_eq!(
            resource("HTTPS://O2.example.com:443/api/acme/mcp/"),
            Ok(Some("acme".to_string()))
        );
        assert_eq!(
            resource("https://o2.example.com/api/acme/mcp?x=1"),
            Err("invalid_target")
        );
    }

    #[test]
    fn app_class_and_label() {
        cache_document();
        let document = metadata_doc::cached(DOC_ID).unwrap();
        let id = registered();
        for (client, redirect, class, label) in [
            (
                id.as_str(),
                "http://localhost:3000/cb",
                AppClass::Local,
                "unverified_local",
            ),
            (
                DOC_ID,
                "http://localhost:61000/callback",
                AppClass::Local,
                "domain_verified",
            ),
            (
                DOC_ID,
                "https://claude.example.ai/api/mcp/auth_callback",
                AppClass::Web,
                "domain_verified",
            ),
        ] {
            let validated = validate(
                &keys(),
                ISSUER,
                &query(client, redirect),
                Some(&document),
                &[],
            )
            .unwrap();
            assert_eq!(validated.app_class(), class, "{redirect}");
            assert_eq!(validated.client.label(), label, "{redirect}");
        }
        assert_eq!(
            validate(
                &keys(),
                ISSUER,
                &query(DOC_ID, "https://claude.example.ai/x"),
                Some(&document),
                &[]
            ),
            Err("redirect")
        );
    }
}
