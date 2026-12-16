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

//! The `{{secrets.NAME}}` reference grammar and host allowlist entries of the secret store.

use std::{fmt, net::IpAddr, sync::LazyLock};

use regex::Regex;
use url::{Host, Url};

pub const MAX_NAME_LEN: usize = 128;

// A namespace typo must survive the scan so callers can refuse it before rendering.
static STORE_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x) \{\{ (?:
            secrets \. (?<name>[A-Za-z_][A-Za-z0-9_]{0,127}) \}\}
          | (?i: \s* secrets? \s* \. )
        )",
    )
    .unwrap()
});

static NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$").unwrap());

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RefError {
    RefTypo,
    PinEntryInvalid,
}

impl RefError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RefTypo => "ref_typo",
            Self::PinEntryInvalid => "pin_entry_invalid",
        }
    }
}

impl fmt::Display for RefError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl std::error::Error for RefError {}

/// One `{{secrets.NAME}}` in a text, with its byte span.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RefToken {
    pub name: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PinPattern {
    host: PinHost,
    port: u16,
}

impl PinPattern {
    pub fn parse(entry: &str) -> Result<Self, RefError> {
        let invalid = RefError::PinEntryInvalid;
        let authority = match entry.split_once("://") {
            Some((scheme, rest)) if scheme.eq_ignore_ascii_case("https") => {
                rest.strip_suffix('/').unwrap_or(rest)
            }
            Some(_) => return Err(invalid),
            None => entry,
        };

        let (host, port) = match authority.rsplit_once(':') {
            Some((host, port)) if !authority.ends_with(']') => {
                if !port.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(invalid);
                }
                let port = port.parse::<u16>().map_err(|_| invalid)?;
                if port == 0 {
                    return Err(invalid);
                }
                (host, port)
            }
            _ => (authority, 443),
        };
        let suffix = host.strip_prefix("*.");
        let parsed = Host::parse(suffix.unwrap_or(host)).map_err(|_| invalid)?;
        let host = PinHost::from_host(parsed, suffix.is_some())?;
        Ok(Self { host, port })
    }

    pub fn matches(&self, url: &str) -> bool {
        Url::parse(url).is_ok_and(|url| self.matches_url(&url))
    }

    /// True only for an `https` URL whose host and port this entry names.
    pub fn matches_url(&self, url: &Url) -> bool {
        if url.scheme() != "https" || url.port_or_known_default() != Some(self.port) {
            return false;
        }
        let Some(host) = url.host() else { return false };
        PinHost::from_host(host.to_owned(), false).is_ok_and(|host| self.host.covers(&host))
    }

    pub fn covers(&self, other: &Self) -> bool {
        self.port == other.port && self.host.covers(&other.host)
    }
}

impl fmt::Display for PinPattern {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("https://")?;
        match &self.host {
            PinHost::Exact(name) => f.write_str(name)?,
            PinHost::Wildcard(suffix) => write!(f, "*.{suffix}")?,
            PinHost::Ip(IpAddr::V4(ip)) => write!(f, "{ip}")?,
            PinHost::Ip(IpAddr::V6(ip)) => write!(f, "[{ip}]")?,
        }
        write!(f, ":{}", self.port)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum PinHost {
    Exact(String),
    Wildcard(String),
    Ip(IpAddr),
}

impl PinHost {
    fn from_host(host: Host<String>, wildcard: bool) -> Result<Self, RefError> {
        match host {
            Host::Domain(mut name) => {
                if name.ends_with('.') {
                    name.pop();
                }
                if name.contains('*') || name.split('.').any(str::is_empty) {
                    return Err(RefError::PinEntryInvalid);
                }
                if wildcard && !wildcard_suffix_is_registrable(&name) {
                    return Err(RefError::PinEntryInvalid);
                }
                Ok(if wildcard {
                    Self::Wildcard(name)
                } else {
                    Self::Exact(name)
                })
            }
            Host::Ipv4(ip) if !wildcard => Ok(Self::Ip(ip.into())),
            Host::Ipv6(ip) if !wildcard => Ok(Self::Ip(ip.into())),
            _ => Err(RefError::PinEntryInvalid),
        }
    }

    fn covers(&self, other: &Self) -> bool {
        if self == other {
            return true;
        }
        match (self, other) {
            (Self::Wildcard(suffix), Self::Exact(name) | Self::Wildcard(name)) => name
                .strip_suffix(suffix)
                .is_some_and(|prefix| prefix.ends_with('.')),
            _ => false,
        }
    }
}

/// Every ref in `text`, in order; a near miss such as `{{secret.X}}` is [`RefError::RefTypo`].
pub fn parse_refs(text: &str) -> Result<Vec<RefToken>, RefError> {
    STORE_REF
        .captures_iter(text)
        .map(|captures| {
            let name = captures.name("name").ok_or(RefError::RefTypo)?;
            let token = captures.get_match();
            Ok(RefToken {
                name: name.as_str().to_owned(),
                start: token.start(),
                end: token.end(),
            })
        })
        .collect()
}

/// Whether `text` holds the literal `{{secrets.` marker, well-formed or not; a disabled store
/// refuses such text so a typo never ships as literal text.
pub fn has_ref_marker(text: &str) -> bool {
    text.contains("{{secrets.")
}

/// Whether `text` holds a ref or a near miss of one, the text the store must look at.
pub fn mentions_secrets(text: &str) -> bool {
    STORE_REF.is_match(text)
}

pub fn is_valid_name(name: &str) -> bool {
    NAME.is_match(name)
}

pub fn parse_pins(entries: &[String]) -> Result<Vec<PinPattern>, RefError> {
    entries
        .iter()
        .map(|entry| PinPattern::parse(entry))
        .collect()
}

/// False for any public suffix, `co.uk` or `github.io` alike (private entries included): a
/// wildcard over one pins every customer of that registry or hosting platform.
pub fn wildcard_suffix_is_registrable(suffix: &str) -> bool {
    let name = suffix.trim_end_matches('.').to_ascii_lowercase();
    psl::domain(name.as_bytes()).is_some()
}

/// Whether any entry of the allowlist admits `url`.
pub fn pins_allow(pins: &[PinPattern], url: &Url) -> bool {
    pins.iter().any(|pin| pin.matches_url(url))
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;

    use super::*;

    #[derive(Deserialize)]
    struct PinVectors {
        parse: Vec<ParseVector>,
        #[serde(rename = "match")]
        matches: Vec<MatchVector>,
    }

    #[derive(Deserialize)]
    struct ParseVector {
        entry: String,
        ok: Option<String>,
    }

    #[derive(Deserialize)]
    struct MatchVector {
        pin: String,
        url: String,
        #[serde(rename = "match")]
        expected: bool,
    }

    #[test]
    fn refs_preserve_names_and_byte_spans() {
        let text = "é{{secrets.A}}/{{secrets._b2}}{{NAME}}";
        assert_eq!(
            parse_refs(text).unwrap(),
            [
                RefToken {
                    name: "A".into(),
                    start: 2,
                    end: 15
                },
                RefToken {
                    name: "_b2".into(),
                    start: 16,
                    end: 31
                },
            ]
        );
        assert!(has_ref_marker(text));
        assert!(has_ref_marker("{{secrets.bad-name}}"));
        assert!(!has_ref_marker("{{NAME}}{{vars.X}}"));
        assert!(!has_ref_marker("{{secret.X}}"));
        assert!(mentions_secrets("{{secret.X}}"));
        assert!(!mentions_secrets("{{NAME}} {{vars.X}} secrets.X"));
        assert!(
            parse_refs("{{NAME}} {{secret}} {{vars.X}}")
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn ref_typos_fail_instead_of_becoming_literal_text() {
        for text in [
            "{{secret.X}}",
            "{{Secrets.X}}",
            "{{SECRET.X}}",
            "{{ secrets.X}}",
            "{{secrets.X }}",
            "{{secrets. X}}",
            "{{secrets.}}",
            "{{secrets.X-Y}}",
            "{{secrets.X}",
            "{{secrets.0X}}",
            "{{secrets.é}}",
            "ok {{secrets.A}} then {{secret.B}}",
        ] {
            assert_eq!(parse_refs(text), Err(RefError::RefTypo), "{text}");
        }
        for (length, valid) in [(MAX_NAME_LEN, true), (MAX_NAME_LEN + 1, false)] {
            let name = "x".repeat(length);
            let result = parse_refs(&format!("{{{{secrets.{name}}}}}"));
            if valid {
                assert_eq!(result.unwrap()[0].name, name);
            } else {
                assert_eq!(result, Err(RefError::RefTypo));
            }
            assert_eq!(is_valid_name(&name), valid);
        }
    }

    #[test]
    fn names_follow_the_ref_grammar() {
        for name in ["A", "_", "api_KEY_2"] {
            assert!(is_valid_name(name), "{name}");
        }
        for name in ["", "2FA", "a-b", "a.b", "é", " A"] {
            assert!(!is_valid_name(name), "{name}");
        }
    }

    #[test]
    fn error_codes_are_stable() {
        assert_eq!(RefError::RefTypo.to_string(), "ref_typo");
        assert_eq!(RefError::PinEntryInvalid.to_string(), "pin_entry_invalid");
    }

    #[test]
    fn shared_pin_vectors() {
        let vectors: PinVectors =
            serde_json::from_str(include_str!("secret_refs/pin_vectors.json")).unwrap();
        for vector in vectors.parse {
            assert_eq!(
                PinPattern::parse(&vector.entry).map(|pin| pin.to_string()),
                vector.ok.ok_or(RefError::PinEntryInvalid),
                "entry {:?}",
                vector.entry,
            );
        }
        for vector in vectors.matches {
            let pin = PinPattern::parse(&vector.pin).unwrap();
            assert_eq!(
                pin.matches(&vector.url),
                vector.expected,
                "{} against {}",
                vector.pin,
                vector.url
            );
        }
    }

    #[test]
    fn pin_coverage_requires_a_subset_of_origins() {
        for (outer, inner, covers) in [
            ("h", "https://H:443/", true),
            ("h", "x.h", false),
            ("h.s", "*.h.s", false),
            ("*.z.s", "*.z.s", true),
            ("*.z.s", "a.z.s", true),
            ("*.z.s", "*.a.b.z.s", true),
            ("*.a.z.s", "*.z.s", false),
            ("*.z.s", "z.s", false),
            ("*.z.s", "az.s", false),
            ("*.z.s", "a.z.s:8443", false),
            ("h", "h:8443", false),
            ("[::1]", "[0:0:0:0:0:0:0:1]", true),
            ("10.0.0.1", "10.0.0.2", false),
        ] {
            let outer = PinPattern::parse(outer).unwrap();
            let inner = PinPattern::parse(inner).unwrap();
            assert_eq!(outer.covers(&inner), covers, "{outer} covers {inner}");
        }
    }

    #[test]
    fn wildcard_pins_need_a_registrable_suffix() {
        for entry in [
            "*.com",
            "*.co.uk",
            "*.COM.au",
            "https://*.org.nz:8443",
            "*.s",
            "*.s.",
            "*.herokuapp.com",
            "*.github.io",
            "*.azurewebsites.net",
            "*.workers.dev",
            "*.vercel.app",
            "*.ne.jp",
            "*.gob.mx",
            "*.nhs.uk",
            "*.me.uk",
        ] {
            assert_eq!(
                PinPattern::parse(entry),
                Err(RefError::PinEntryInvalid),
                "{entry}"
            );
        }
        for entry in [
            "*.example.com",
            "*.example.co.uk",
            "*.a.s",
            "*.cloud.example",
            "*.team.github.io",
            "*.svc.cluster.local",
        ] {
            assert!(PinPattern::parse(entry).is_ok(), "{entry}");
        }
        assert!(parse_pins(&["a.example".into(), "*.co.uk".into()]).is_err());
        assert!(PinPattern::parse("co.uk").is_ok());
    }

    #[test]
    fn pin_lists_accept_any_matching_origin() {
        let pins = parse_pins(&["a".into(), "b".into()]).unwrap();
        let url = |text: &str| Url::parse(text).unwrap();
        assert!(pins_allow(&pins, &url("https://b/path")));
        assert!(!pins_allow(&pins, &url("https://c/")));
        assert!(!pins_allow(&[], &url("https://a/")));
        assert!(matches!(
            parse_pins(&["a".into(), "*".into()]),
            Err(RefError::PinEntryInvalid)
        ));
    }

    #[test]
    fn pins_match_only_the_host_a_client_would_connect_to() {
        for (pin, url) in [
            ("api.example.com", "https://api.example.com@evil.example/"),
            (
                "api.example.com",
                "https://api.example.com:443@evil.example/",
            ),
            ("api.example.com", "https://evil.example\\@api.example.com/"),
            ("api.example.com", "https://evil.example#@api.example.com"),
            ("api.example.com", "https://evil.example?@api.example.com"),
            ("api.example.com", "https://api.example.com.evil.example/"),
            (
                "api.example.com",
                "https://api.example.com%2F.evil.example/",
            ),
            ("apple.example", "https://\u{0430}pple.example/"),
            ("*.example.com", "https://example.com.evil.example/"),
            ("*.example.com", "https://evilexample.com/"),
            ("10.0.0.1", "https://[::ffff:10.0.0.1]/"),
            ("api.example.com", "wss://api.example.com/"),
        ] {
            let pattern = PinPattern::parse(pin).unwrap();
            assert!(!pattern.matches(url), "{pin} matched {url}");
        }
        for (pin, url) in [
            ("api.example.com", "https://user@API.example.com./x"),
            ("*.example.com", "https://a.b.example.com/"),
        ] {
            assert!(PinPattern::parse(pin).unwrap().matches(url), "{pin} {url}");
        }
    }

    #[test]
    fn pin_entries_refuse_credentials_extra_ports_and_bare_wildcards() {
        for entry in [
            "https://user:pw@h",
            "user:pw@h",
            "h:443:443",
            "https://h:+443",
            " *.example.com",
            "*.*.example.com",
            "*.localhost",
            "*.co.UK",
            "h/x",
            "https://h\\",
        ] {
            assert_eq!(
                PinPattern::parse(entry),
                Err(RefError::PinEntryInvalid),
                "{entry:?}"
            );
        }
    }
}
