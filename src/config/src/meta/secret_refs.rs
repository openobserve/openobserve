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
/// Re-exported so crates without their own `zeroize` dependency can hold a resolved value.
pub use zeroize::Zeroizing;

pub const MAX_NAME_LEN: usize = 128;
/// What every ref of a URL slot's stored context becomes, so a changed literal part is a new use.
pub const SECRET_PLACEHOLDER: &str = "{{secret}}";
/// An allowlist entry that admits a synthetic private location rather than a host.
pub const LOCATION_PREFIX: &str = "location:";
const PLACEHOLDER_STEM: &str = "o2ref";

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

/// Why a URL slot template or its rendering was refused.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UrlRefError {
    RefTypo,
    /// A ref outside the userinfo password, a path segment or a query value, or a template the
    /// splitter and `url::Url` read differently.
    RefNotAllowed,
    /// Not a URL, or a rendering that leaves the template's origin, username or path prefix.
    Invalid,
}

/// The part of a URL slot a ref sits in.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum UrlPart {
    Password,
    Path,
    QueryValue,
}

/// A checked URL slot template: the origin its literal text names and the context `kept` compares.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UrlTemplate {
    pub origin: Url,
    pub context: String,
    username: String,
    path_prefix: String,
    refs: Vec<(RefToken, UrlPart)>,
}

/// A URL with secret values in it. No `Debug`, `Display` or `Serialize`: it is never logged,
/// stored or labelled; senders log the destination name or origin instead.
pub struct RenderedUrl(Url);

impl RenderedUrl {
    pub fn as_url(&self) -> &Url {
        &self.0
    }

    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }

    /// `scheme://host[:port]`, which holds no value since refs never sit in the authority's host.
    pub fn origin(&self) -> String {
        origin_text(&self.0)
    }
}

/// Byte offsets of a template's parts, found before any URL parse; the last `@` of the authority
/// ends the userinfo, as `url::Url` reads it.
struct UrlSplit {
    scheme_end: usize,
    authority: (usize, usize),
    at: Option<usize>,
    colon: Option<usize>,
    path_end: usize,
    query_end: usize,
}

impl UrlSplit {
    fn new(template: &str) -> Result<Self, UrlRefError> {
        let scheme_end = template.find("://").ok_or(UrlRefError::Invalid)?;
        let scheme = &template[..scheme_end];
        let scheme_ok = scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if !scheme_ok {
            return Err(if scheme.contains('{') {
                UrlRefError::RefNotAllowed
            } else {
                UrlRefError::Invalid
            });
        }
        let start = scheme_end + 3;
        let end_of = |from: usize, stops: &[char]| {
            template[from..]
                .find(stops)
                .map_or(template.len(), |at| from + at)
        };
        let authority_end = end_of(start, &['/', '?', '#']);
        let at = template[start..authority_end]
            .rfind('@')
            .map(|at| start + at);
        let colon = at.and_then(|at| template[start..at].find(':').map(|c| start + c));
        if at.map_or(start, |at| at + 1) >= authority_end {
            return Err(UrlRefError::Invalid);
        }
        let path_end = end_of(authority_end, &['?', '#']);
        let query_end = if template[path_end..].starts_with('?') {
            end_of(path_end, &['#'])
        } else {
            path_end
        };
        Ok(Self {
            scheme_end,
            authority: (start, authority_end),
            at,
            colon,
            path_end,
            query_end,
        })
    }

    fn part_of(&self, template: &str, token: &RefToken) -> Result<UrlPart, UrlRefError> {
        let (start, authority_end) = self.authority;
        let refused = Err(UrlRefError::RefNotAllowed);
        if token.start < start {
            return refused;
        }
        if token.end <= authority_end {
            return match (self.at, self.colon) {
                (Some(at), Some(colon)) if token.start > colon && token.end <= at => {
                    Ok(UrlPart::Password)
                }
                _ => refused,
            };
        }
        if token.end <= self.path_end {
            return Ok(UrlPart::Path);
        }
        if token.end <= self.query_end {
            let pair_start = template[self.path_end..token.start]
                .rfind('&')
                .map_or(self.path_end, |at| self.path_end + at);
            return if template[pair_start..token.start].contains('=') {
                Ok(UrlPart::QueryValue)
            } else {
                refused
            };
        }
        refused
    }

    /// `scheme://[username@]host[:port]/`, the literal text the origin and username come from.
    fn literal_origin(&self, template: &str) -> Result<Url, UrlRefError> {
        let (start, authority_end) = self.authority;
        let scheme = &template[..self.scheme_end];
        let text = match self.at {
            Some(at) => {
                let user = &template[start..self.colon.unwrap_or(at)];
                format!("{scheme}://{user}@{}/", &template[at + 1..authority_end])
            }
            None => format!("{scheme}://{}/", &template[start..authority_end]),
        };
        Url::parse(&text).map_err(|_| UrlRefError::Invalid)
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

/// Whether `text` is well-formed refs and at most a leading scheme word such as `Bearer`, so
/// showing it reveals no literal credential.
pub fn holds_only_refs(text: &str) -> bool {
    let Ok(refs) = parse_refs(text) else {
        return false;
    };
    let Some(first) = refs.first() else {
        return false;
    };
    let between = refs
        .windows(2)
        .map(|pair| &text[pair[0].end..pair[1].start]);
    let tail = refs.last().map_or("", |last| &text[last.end..]);
    let scheme = text[..first.start].trim();
    between.chain([tail]).all(|gap| gap.trim().is_empty())
        && scheme.chars().all(|c| c.is_ascii_alphabetic())
}

/// Whether any entry of the allowlist admits `url`.
pub fn pins_allow(pins: &[PinPattern], url: &Url) -> bool {
    pins.iter().any(|pin| pin.matches_url(url))
}

/// The allowlist split into host pins and the ids of its `location:<id>` entries.
pub fn parse_allowlist(entries: &[String]) -> Result<(Vec<PinPattern>, Vec<String>), RefError> {
    let mut pins = Vec::new();
    let mut locations = Vec::new();
    for entry in entries {
        match entry.strip_prefix(LOCATION_PREFIX) {
            Some(id) if is_location_id(id) => locations.push(id.to_string()),
            Some(_) => return Err(RefError::PinEntryInvalid),
            None => pins.push(PinPattern::parse(entry)?),
        }
    }
    Ok((pins, locations))
}

/// `https://host:port/` for a URL of any scheme; `url` keeps `smtp` and `ssh` hosts as opaque
/// text, and this lowercases and IDNA-converts them so a pin can match.
pub fn host_probe(url: &Url) -> Option<Url> {
    let host = url.host_str().filter(|host| !host.is_empty())?;
    let port = url.port().or_else(|| default_port(url.scheme()))?;
    Url::parse(&format!("https://{host}:{port}/")).ok()
}

pub fn default_port(scheme: &str) -> Option<u16> {
    match scheme {
        "https" => Some(443),
        "http" => Some(80),
        "smtps" => Some(465),
        "smtp" => Some(25),
        "ssh" => Some(22),
        _ => None,
    }
}

/// Checks a URL slot template: refs only in the userinfo password, path segments or query values,
/// and the splitter and `url::Url` agree on every part.
pub fn parse_url_template(template: &str) -> Result<UrlTemplate, UrlRefError> {
    if template
        .chars()
        .any(|c| c == '\\' || c.is_whitespace() || c.is_control())
        || template.to_ascii_lowercase().contains(PLACEHOLDER_STEM)
    {
        return Err(UrlRefError::RefNotAllowed);
    }
    let tokens = parse_refs(template).map_err(|_| UrlRefError::RefTypo)?;
    let split = UrlSplit::new(template)?;
    let refs = tokens
        .into_iter()
        .map(|token| split.part_of(template, &token).map(|part| (token, part)))
        .collect::<Result<Vec<_>, _>>()?;
    let marked = replace_refs(template, &refs, placeholder);
    let parsed = Url::parse(&marked).map_err(|_| UrlRefError::Invalid)?;
    let literal = split.literal_origin(template)?;
    let agree = parsed.scheme() == literal.scheme()
        && parsed.host_str() == literal.host_str()
        && parsed.port() == literal.port()
        && parsed.username() == literal.username()
        && !parsed
            .fragment()
            .is_some_and(|fragment| fragment.contains(PLACEHOLDER_STEM))
        && refs
            .iter()
            .enumerate()
            .all(|(n, (_, part))| holds(&parsed, *part, &placeholder(n)));
    if !agree {
        return Err(UrlRefError::RefNotAllowed);
    }
    let origin =
        Url::parse(&format!("{}/", origin_text(&parsed))).map_err(|_| UrlRefError::Invalid)?;
    let path = parsed.path();
    let before_ref = path.find(PLACEHOLDER_STEM).map_or(path, |at| &path[..at]);
    let path_prefix = before_ref
        .rfind('/')
        .map_or("", |at| &before_ref[..=at])
        .to_string();
    Ok(UrlTemplate {
        origin,
        context: replace_refs(template, &refs, |_| SECRET_PLACEHOLDER.to_string()),
        username: parsed.username().to_string(),
        path_prefix,
        refs,
    })
}

/// The template with each ref's value percent-encoded for its part, refused unless it keeps the
/// template's origin, username and literal path prefix.
pub fn render_url_template<'v>(
    template: &str,
    value: impl Fn(&str) -> Option<&'v str>,
) -> Result<RenderedUrl, UrlRefError> {
    let checked = parse_url_template(template)?;
    let mut out = Zeroizing::new(String::with_capacity(template.len()));
    let mut end = 0;
    for (token, part) in &checked.refs {
        out.push_str(&template[end..token.start]);
        let text = value(&token.name).ok_or(UrlRefError::Invalid)?;
        match part {
            UrlPart::Path => push_path_value(&mut out, text)?,
            UrlPart::Password | UrlPart::QueryValue => push_encoded(&mut out, text),
        }
        end = token.end;
    }
    out.push_str(&template[end..]);
    let url = Url::parse(&out).map_err(|_| UrlRefError::Invalid)?;
    let kept = origin_text(&url) == origin_text(&checked.origin)
        && url.username() == checked.username
        && url.path().starts_with(&checked.path_prefix);
    if !kept {
        return Err(UrlRefError::Invalid);
    }
    Ok(RenderedUrl(url))
}

/// `value` as a path slot renders it, `/` kept between encoded pieces; `None` when a path slot
/// refuses it.
pub fn path_rendering(value: &str) -> Option<String> {
    let mut out = String::new();
    push_path_value(&mut out, value).ok()?;
    Some(out)
}

fn is_location_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_NAME_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn placeholder(n: usize) -> String {
    format!("{PLACEHOLDER_STEM}{n:04}")
}

fn replace_refs(
    template: &str,
    refs: &[(RefToken, UrlPart)],
    with: impl Fn(usize) -> String,
) -> String {
    let mut out = String::with_capacity(template.len());
    let mut end = 0;
    for (n, (token, _)) in refs.iter().enumerate() {
        out.push_str(&template[end..token.start]);
        out.push_str(&with(n));
        end = token.end;
    }
    out.push_str(&template[end..]);
    out
}

fn holds(url: &Url, part: UrlPart, marker: &str) -> bool {
    match part {
        UrlPart::Password => url.password().is_some_and(|pw| pw.contains(marker)),
        UrlPart::Path => url.path().contains(marker),
        UrlPart::QueryValue => url
            .query_pairs()
            .any(|(key, value)| value.contains(marker) && !key.contains(marker)),
    }
}

fn origin_text(url: &Url) -> String {
    let port = url
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    format!("{}://{}{port}", url.scheme(), url.host_str().unwrap_or(""))
}

/// Each `/`-separated piece of a path value is one encoded segment; an empty, `.` or `..` piece
/// would let the value walk out of the template's path.
fn push_path_value(out: &mut String, value: &str) -> Result<(), UrlRefError> {
    for (n, segment) in value.split('/').enumerate() {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(UrlRefError::Invalid);
        }
        if n > 0 {
            out.push('/');
        }
        push_encoded(out, segment);
    }
    Ok(())
}

/// Percent-encodes every byte outside RFC 3986 unreserved.
fn push_encoded(out: &mut String, value: &str) {
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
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

    fn render(template: &str, value: &str) -> Result<String, UrlRefError> {
        render_url_template(template, |_| Some(value)).map(|url| url.as_str().to_string())
    }

    #[test]
    fn url_refs_outside_password_path_and_query_values_are_refused() {
        for template in [
            "{{secrets.A}}://h/",
            "https://{{secrets.A}}/",
            "https://h{{secrets.A}}.example/",
            "https://h:{{secrets.A}}/",
            "https://{{secrets.A}}:pw@h/",
            "https://{{secrets.A}}@h/",
            "https://h/?{{secrets.A}}=x",
            "https://h/?{{secrets.A}}",
            "https://h/x#{{secrets.A}}",
            "https://h/x?a=1#t={{secrets.A}}",
        ] {
            assert_eq!(
                parse_url_template(template),
                Err(UrlRefError::RefNotAllowed),
                "{template}"
            );
        }
        for template in [
            "https://u:{{secrets.A}}@h/",
            "https://h/hooks/{{secrets.A}}",
            "https://h/a&b=c/{{secrets.A}}",
            "https://h/x?a=1&token={{secrets.A}}",
            "https://h/x?token=pre{{secrets.A}}post",
        ] {
            assert!(parse_url_template(template).is_ok(), "{template}");
        }
        assert_eq!(
            parse_url_template("https://h/{{secret.A}}"),
            Err(UrlRefError::RefTypo)
        );
    }

    #[test]
    fn backslash_whitespace_controls_and_placeholder_text_are_refused() {
        for template in [
            "https://h/a\\{{secrets.A}}",
            "https://h/a {{secrets.A}}",
            "https://h/a\t{{secrets.A}}",
            "https://h/a\n{{secrets.A}}",
            "https://h/a\r{{secrets.A}}",
            "https://h/a\u{7}{{secrets.A}}",
            "https://h/o2ref0000/{{secrets.A}}",
            "https://h/O2REF/{{secrets.A}}",
        ] {
            assert_eq!(
                parse_url_template(template),
                Err(UrlRefError::RefNotAllowed),
                "{template:?}"
            );
        }
    }

    #[test]
    fn the_splitter_and_the_parser_must_read_the_same_parts() {
        let template = "https://h/x?a={{secrets.A}}";
        let split = UrlSplit::new(template).unwrap();
        let token = &parse_refs(template).unwrap()[0];
        assert_eq!(split.part_of(template, token), Ok(UrlPart::QueryValue));
        let forged = [(token.clone(), UrlPart::Path)];
        let parsed = Url::parse(&replace_refs(template, &forged, placeholder)).unwrap();
        assert!(!holds(&parsed, UrlPart::Path, &placeholder(0)));
        assert!(holds(&parsed, UrlPart::QueryValue, &placeholder(0)));
    }

    #[test]
    fn url_template_context_and_origin_come_from_the_literal_text() {
        let checked = parse_url_template(
            "https://User:{{secrets.A}}@Hooks.Example.com:8443/T/{{secrets.B}}?x=1&k={{secrets.A}}",
        )
        .unwrap();
        assert_eq!(checked.origin.as_str(), "https://hooks.example.com:8443/");
        assert_eq!(
            checked.context,
            "https://User:{{secret}}@Hooks.Example.com:8443/T/{{secret}}?x=1&k={{secret}}"
        );
        let default_port = parse_url_template("https://h:443/{{secrets.A}}").unwrap();
        assert_eq!(default_port.origin.as_str(), "https://h/");
        let a = parse_url_template("https://h/a/{{secrets.A}}").unwrap();
        let b = parse_url_template("https://h/b/{{secrets.A}}").unwrap();
        assert_eq!(a.origin, b.origin);
        assert_ne!(a.context, b.context);
    }

    #[test]
    fn a_password_value_with_an_at_sign_stays_userinfo() {
        let url = render("https://user:{{secrets.X}}@api.example/x", "a@evil.test").unwrap();
        let parsed = Url::parse(&url).unwrap();
        assert_eq!(parsed.host_str(), Some("api.example"));
        assert_eq!(parsed.password(), Some("a%40evil.test"));
        assert_eq!(parsed.username(), "user");
    }

    #[test]
    fn path_values_cannot_walk_out_of_the_template_path() {
        for value in ["../other", "..", ".", "a//b", "a/", "/a", "a/./b"] {
            assert_eq!(
                render("https://h/hooks/{{secrets.X}}", value),
                Err(UrlRefError::Invalid),
                "{value}"
            );
        }
        assert_eq!(
            render("https://h/hooks/{{secrets.X}}", "a\\b").unwrap(),
            "https://h/hooks/a%5Cb"
        );
        assert_eq!(
            render("https://h/hooks/{{secrets.X}}/end", "T1/B2/x%2F").unwrap(),
            "https://h/hooks/T1/B2/x%252F/end"
        );
        assert_eq!(
            render("https://h/hooks/{{secrets.X}}", "a?b#c").unwrap(),
            "https://h/hooks/a%3Fb%23c"
        );
    }

    #[test]
    fn query_values_are_encoded_so_they_cannot_add_parameters() {
        let url = render("https://h/x?token={{secrets.X}}&keep=1", "x&redirect=y").unwrap();
        assert_eq!(url, "https://h/x?token=x%26redirect%3Dy&keep=1");
        let pairs: Vec<(String, String)> = Url::parse(&url)
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect();
        assert_eq!(pairs.len(), 2);
        assert_eq!(
            render("https://h/x?t={{secrets.X}}", "a+b").unwrap(),
            "https://h/x?t=a%2Bb"
        );
    }

    #[test]
    fn a_rendering_that_leaves_the_origin_or_prefix_is_refused() {
        assert_eq!(
            render_url_template("https://h/a/{{secrets.X}}", |_| None).err(),
            Some(UrlRefError::Invalid)
        );
        assert_eq!(
            render_url_template("https://h/a/%2e{{secrets.X}}", |_| Some(".")).err(),
            Some(UrlRefError::Invalid)
        );
        let checked = parse_url_template("https://h/a/b/{{secrets.X}}").unwrap();
        assert_eq!(checked.path_prefix, "/a/b/");
        let moved = Url::parse("https://other/a/b/x").unwrap();
        assert_ne!(origin_text(&moved), origin_text(&checked.origin));
    }

    #[test]
    fn rendered_urls_have_no_debug_display_or_serialize() {
        // Inherent consts win only when the bound holds; otherwise the trait's `false` applies.
        trait Absent {
            const DEBUG: bool = false;
            const DISPLAY: bool = false;
            const SERIALIZE: bool = false;
        }
        struct Debugs<T>(std::marker::PhantomData<T>);
        struct Displays<T>(std::marker::PhantomData<T>);
        struct Serializes<T>(std::marker::PhantomData<T>);
        impl<T> Absent for T {}
        impl<T: fmt::Debug> Debugs<T> {
            const DEBUG: bool = true;
        }
        impl<T: fmt::Display> Displays<T> {
            const DISPLAY: bool = true;
        }
        impl<T: serde::Serialize> Serializes<T> {
            const SERIALIZE: bool = true;
        }
        let seen = std::hint::black_box([
            Debugs::<RenderedUrl>::DEBUG,
            Displays::<RenderedUrl>::DISPLAY,
            Serializes::<RenderedUrl>::SERIALIZE,
        ]);
        assert_eq!(seen, [false; 3]);
        let control = std::hint::black_box([
            Debugs::<String>::DEBUG,
            Displays::<String>::DISPLAY,
            Serializes::<String>::SERIALIZE,
        ]);
        assert_eq!(control, [true; 3]);
    }

    #[test]
    fn host_probes_normalise_smtp_and_ssh_hosts() {
        let probe = |text: &str| host_probe(&Url::parse(text).unwrap()).map(|u| u.to_string());
        assert_eq!(
            probe("smtp://Mail.Example.com"),
            Some("https://mail.example.com:25/".into())
        );
        assert_eq!(
            probe("ssh://BÜCHER.example:2222"),
            Some("https://xn--bcher-kva.example:2222/".into())
        );
        assert_eq!(
            probe("smtps://m.example"),
            Some("https://m.example:465/".into())
        );
        assert_eq!(probe("https://h/"), Some("https://h/".into()));
        assert_eq!(probe("gopher://h/"), None);
    }

    #[test]
    fn allowlists_split_hosts_from_location_entries() {
        let (pins, locations) =
            parse_allowlist(&["a.example".into(), "location:loc_1".into()]).unwrap();
        assert_eq!(pins.len(), 1);
        assert_eq!(locations, ["loc_1"]);
        for bad in ["location:", "location:a b", "location:a/b"] {
            assert_eq!(
                parse_allowlist(&[bad.into()]),
                Err(RefError::PinEntryInvalid),
                "{bad}"
            );
        }
    }

    #[test]
    fn only_refs_and_a_scheme_word_count_as_ref_text() {
        for text in [
            "{{secrets.KEY}}",
            " {{secrets.KEY}} ",
            "Bearer {{secrets.KEY}}",
            "{{secrets.A}} {{secrets.B}}",
        ] {
            assert!(holds_only_refs(text), "{text:?}");
        }
        for text in [
            "",
            "sk-literal",
            "sk-literal {{secrets.KEY}}",
            "{{secrets.KEY}} sk-literal",
            "{{secrets.A}}:pw{{secrets.B}}",
            "Bearer sk-1 {{secrets.KEY}}",
            "{{secret.KEY}}",
        ] {
            assert!(!holds_only_refs(text), "{text:?}");
        }
    }
}
