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

//! Redirect URIs (design E15): strict parse, loopback by exact host, canonical form.

use infra::mcp_oauth::{grant::AppClass, sha256_hex};
use url::{Host, Url};

const LOOPBACK_HOSTS: [&str; 3] = ["localhost", "127.0.0.1", "[::1]"];

/// A redirect URI that passed the strict rules, held in the canonical form O2 redirects to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Redirect {
    url: Url,
}

impl Redirect {
    /// Loopback over http on any port, or https to a domain; no userinfo, fragment or wildcard.
    pub fn parse(raw: &str) -> Option<Self> {
        if raw.contains('*') || raw.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return None;
        }
        let url = Url::parse(raw).ok()?;
        if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
            return None;
        }
        let loopback = url
            .host_str()
            .is_some_and(|host| LOOPBACK_HOSTS.contains(&host));
        match url.scheme() {
            "http" if loopback => Some(Self { url }),
            "https" if !loopback && matches!(url.host(), Some(Host::Domain(_))) => {
                Some(Self { url })
            }
            _ => None,
        }
    }

    pub fn class(&self) -> AppClass {
        if self.url.scheme() == "http" {
            AppClass::Local
        } else {
            AppClass::Web
        }
    }

    pub fn host(&self) -> &str {
        self.url.host_str().unwrap_or_default()
    }

    pub fn as_str(&self) -> &str {
        self.url.as_str()
    }

    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Whether `requested` is this registered redirect; native apps pick a free loopback port at
    /// run time, so loopback compares everything but the port.
    pub fn matches(&self, requested: &Redirect) -> bool {
        if self.class() == AppClass::Local && requested.class() == AppClass::Local {
            self.url.host_str() == requested.url.host_str()
                && self.url.path() == requested.url.path()
                && self.url.query() == requested.url.query()
        } else {
            self.url == requested.url
        }
    }
}

/// Parses a client's redirect set into its sorted canonical forms; one bad entry refuses the set.
pub fn parse_set(raws: &[String]) -> Option<Vec<Redirect>> {
    let mut set = raws
        .iter()
        .map(|raw| Redirect::parse(raw))
        .collect::<Option<Vec<_>>>()?;
    set.sort_by(|a, b| a.as_str().cmp(b.as_str()));
    set.dedup();
    Some(set)
}

/// The grant's record of the set consented to; any change to the set means consent again.
pub fn set_hash(set: &[Redirect]) -> String {
    let mut forms: Vec<&str> = set.iter().map(Redirect::as_str).collect();
    forms.sort_unstable();
    sha256_hex(&forms.join("\n"))
}

pub fn find<'a>(set: &'a [Redirect], requested: &Redirect) -> Option<&'a Redirect> {
    set.iter().find(|registered| registered.matches(requested))
}
