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

//! The `{{secrets.NAME}}` reference grammar of the secret store.

use std::{fmt, sync::LazyLock};

use regex::Regex;
use url::Url;
/// Re-exported so crates without their own `zeroize` dependency can hold a resolved value.
pub use zeroize::Zeroizing;

pub const MAX_NAME_LEN: usize = 128;
/// What every ref of a URL slot's stored context becomes, so a changed literal part is a new use.
pub const SECRET_PLACEHOLDER: &str = "{{secret}}";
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
}

impl RefError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RefTypo => "ref_typo",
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

/// Every ref in `text`, in order, its name folded by [`fold_name`]; a near miss such as
/// `{{secret.X}}` is [`RefError::RefTypo`].
pub fn parse_refs(text: &str) -> Result<Vec<RefToken>, RefError> {
    STORE_REF
        .captures_iter(text)
        .map(|captures| {
            let name = captures.name("name").ok_or(RefError::RefTypo)?;
            let token = captures.get_match();
            Ok(RefToken {
                name: fold_name(name.as_str()),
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

/// Whether `text` holds a percent-encoded `{{secrets.`, a ref an editor encoded into a URL; sent
/// as is it would reach the wrong URL, so a save refuses it as a typo.
pub fn has_encoded_ref(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    text.contains("%7b%7bsecrets.") || text.contains("%7b%7bsecrets%2e")
}

/// Whether `text` holds a ref or a near miss of one, the text the store must look at.
pub fn mentions_secrets(text: &str) -> bool {
    STORE_REF.is_match(text)
}

pub fn is_valid_name(name: &str) -> bool {
    NAME.is_match(name)
}

/// The one spelling of a name: stored names and refs compare after this ASCII fold.
pub fn fold_name(name: &str) -> String {
    name.to_ascii_uppercase()
}

/// Whether `text` is well-formed refs and at most a leading scheme word such as `Bearer` set off
/// by whitespace, so showing it reveals no literal credential (`LITERAL{{secrets.X}}` is mixed).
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
    let prefix = text[..first.start].trim_start();
    let scheme = prefix.trim_end();
    let scheme_ok = scheme.is_empty()
        || (scheme.len() < prefix.len() && scheme.chars().all(|c| c.is_ascii_alphabetic()));
    between.chain([tail]).all(|gap| gap.trim().is_empty()) && scheme_ok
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
    use super::*;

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
                    name: "_B2".into(),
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
                assert_eq!(result.unwrap()[0].name, fold_name(&name));
            } else {
                assert_eq!(result, Err(RefError::RefTypo));
            }
            assert_eq!(is_valid_name(&name), valid);
        }
    }

    #[test]
    fn ref_names_fold_to_upper_case_and_keep_their_spans() {
        let text = "{{secrets.api_Key}} {{secrets.API_KEY}}";
        let refs = parse_refs(text).unwrap();
        assert_eq!(refs[0].name, "API_KEY");
        assert_eq!(refs[1].name, "API_KEY");
        assert_eq!(&text[refs[0].start..refs[0].end], "{{secrets.api_Key}}");
        assert_eq!(fold_name("é_a"), "é_A");
        let url = render_url_template("https://h/x?t={{secrets.tok}}", |name| {
            (name == "TOK").then_some("v")
        });
        assert_eq!(url.unwrap().as_str(), "https://h/x?t=v");
    }

    #[test]
    fn a_percent_encoded_ref_is_caught() {
        assert!(has_encoded_ref("https://h/%7B%7Bsecrets.PATH%7D%7D"));
        assert!(has_encoded_ref("https://h/x?t=%7b%7bsecrets%2eK%7d%7d"));
        assert!(!has_encoded_ref("https://h/{{secrets.PATH}}"));
        assert!(!has_encoded_ref("https://h/%7B%7Bvars.X%7D%7D"));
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
    fn only_refs_and_a_scheme_word_count_as_ref_text() {
        for text in [
            "{{secrets.KEY}}",
            " {{secrets.KEY}} ",
            "Bearer {{secrets.KEY}}",
            " Bearer {{secrets.KEY}} ",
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
            "LITERAL{{secrets.KEY}}",
            "Bearer{{secrets.KEY}}",
            "{{secret.KEY}}",
        ] {
            assert!(!holds_only_refs(text), "{text:?}");
        }
    }
}
