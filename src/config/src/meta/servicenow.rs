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

//! How a ServiceNow destination signs in: the saved keys, their check and the Basic credential.

use crate::meta::{
    destinations::Endpoint,
    secret_refs::{Zeroizing, mentions_secrets, parse_refs},
};

pub const SERVICENOW_DESTINATION_TYPE: &str = "servicenow";
pub const AUTH_KEY: &str = "servicenow_auth";
pub const USERNAME_KEY: &str = "servicenow_username";
pub const PASSWORD_KEY: &str = "servicenow_password";
const API_KEY_HEADER: &str = "x-sn-apikey";
const SIGN_IN_KEYS: [&str; 3] = [AUTH_KEY, USERNAME_KEY, PASSWORD_KEY];
/// `render_format` values that make a destination another platform whatever its type is.
const OTHER_FORMATS: [&str; 7] = [
    "slack",
    "teams_adaptivecard",
    "teams_messagecard",
    "discord",
    "pagerduty",
    "opsgenie",
    "webhook",
];

/// A sign-in method named by `servicenow_auth`; a destination without one keeps its own headers.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignIn {
    Basic,
    ApiKey,
}

impl SignIn {
    /// The method a ServiceNow endpoint names; other destinations never have one. [pure]
    pub fn of(endpoint: &Endpoint) -> Result<Option<Self>, String> {
        if !is_servicenow(endpoint) {
            return Ok(None);
        }
        match endpoint.metadata.get(AUTH_KEY).map(String::as_str) {
            None => Ok(None),
            Some("basic") => Ok(Some(Self::Basic)),
            Some("api_key") => Ok(Some(Self::ApiKey)),
            Some(_) => Err(format!("{AUTH_KEY} must be basic or api_key.")),
        }
    }
}

/// Whether the endpoint carries any sign-in key, valid or not. [pure]
pub fn has_sign_in_key(endpoint: &Endpoint) -> bool {
    SIGN_IN_KEYS
        .iter()
        .any(|key| endpoint.metadata.contains_key(*key))
}

/// Refuses a sign-in that is incomplete, mixed with another credential or off ServiceNow. [pure]
pub fn check(endpoint: &Endpoint) -> Result<(), String> {
    if !is_servicenow(endpoint) {
        return refuse_keys(
            endpoint,
            &SIGN_IN_KEYS,
            "is only used by a ServiceNow destination",
        );
    }
    let not_basic = "is only used when servicenow_auth is basic";
    match SignIn::of(endpoint)? {
        None => refuse_keys(endpoint, &[USERNAME_KEY, PASSWORD_KEY], not_basic),
        Some(SignIn::Basic) => check_basic(endpoint),
        Some(SignIn::ApiKey) => {
            refuse_keys(endpoint, &[USERNAME_KEY, PASSWORD_KEY], not_basic)?;
            check_api_key(endpoint)
        }
    }
}

/// `username:password` once the store resolved the password; `None` while it holds a ref. [pure]
pub fn basic_credential(endpoint: &Endpoint) -> Option<Zeroizing<String>> {
    let username = endpoint.metadata.get(USERNAME_KEY)?;
    let password = endpoint.metadata.get(PASSWORD_KEY)?;
    let resolved = !password.is_empty() && !mentions_secrets(password);
    resolved.then(|| Zeroizing::new(format!("{username}:{password}")))
}

/// The sign-in of an endpoint about to be sent, refused unless its credential was resolved. [pure]
pub fn signed(endpoint: &Endpoint) -> Result<Option<SignIn>, String> {
    let Some(sign_in) = SignIn::of(endpoint)? else {
        return Ok(None);
    };
    let credential = match sign_in {
        SignIn::Basic => "authorization",
        SignIn::ApiKey => API_KEY_HEADER,
    };
    let present = header_values(endpoint, credential).any(|value| !value.trim().is_empty());
    let unresolved = endpoint.metadata.contains_key(PASSWORD_KEY)
        || endpoint
            .headers
            .iter()
            .flatten()
            .any(|(_, value)| mentions_secrets(value));
    if present && !unresolved {
        Ok(Some(sign_in))
    } else {
        Err(
            "Not sent: the ServiceNow sign-in holds a {{secrets.NAME}} reference that was not \
             resolved."
                .into(),
        )
    }
}

fn is_servicenow(endpoint: &Endpoint) -> bool {
    match endpoint.metadata.get("render_format").map(String::as_str) {
        Some(SERVICENOW_DESTINATION_TYPE) => true,
        Some(format) if OTHER_FORMATS.contains(&format) => false,
        // As in `derive_channel_format`, "auto" and an unknown format leave it to the type.
        Some(_) | None => endpoint.destination_type.as_deref() == Some(SERVICENOW_DESTINATION_TYPE),
    }
}

fn has_header(endpoint: &Endpoint, name: &str) -> bool {
    header_values(endpoint, name).next().is_some()
}

fn header_values<'a>(endpoint: &'a Endpoint, name: &str) -> impl Iterator<Item = &'a str> {
    endpoint
        .headers
        .iter()
        .flatten()
        .filter(move |(key, _)| key.trim().eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn refuse_keys(endpoint: &Endpoint, keys: &[&str], reason: &str) -> Result<(), String> {
    match keys
        .iter()
        .find(|key| endpoint.metadata.contains_key(**key))
    {
        Some(key) => Err(format!("{key} {reason}.")),
        None => Ok(()),
    }
}

fn check_basic(endpoint: &Endpoint) -> Result<(), String> {
    let username = endpoint
        .metadata
        .get(USERNAME_KEY)
        .map_or("", String::as_str);
    if username.trim().is_empty() {
        return Err(format!("servicenow_auth basic needs {USERNAME_KEY}."));
    }
    // Basic splits user and password at the first ':' (RFC 7617), so a username cannot hold one.
    if username.contains(':') {
        return Err(format!("{USERNAME_KEY} cannot contain ':'."));
    }
    if mentions_secrets(username) {
        return Err(format!(
            "{USERNAME_KEY} is plain text and cannot hold a {{{{secrets.NAME}}}} reference."
        ));
    }
    let password = endpoint
        .metadata
        .get(PASSWORD_KEY)
        .map_or("", String::as_str);
    if !is_one_secret(password) {
        return Err(format!(
            "{PASSWORD_KEY} must be exactly one {{{{secrets.NAME}}}} reference and nothing else."
        ));
    }
    if has_header(endpoint, "authorization") {
        return Err(
            "Remove the Authorization header: servicenow_auth basic signs in with \
             servicenow_username and servicenow_password."
                .into(),
        );
    }
    if has_header(endpoint, API_KEY_HEADER) {
        return Err(format!(
            "The {API_KEY_HEADER} header is only used when servicenow_auth is api_key."
        ));
    }
    Ok(())
}

fn check_api_key(endpoint: &Endpoint) -> Result<(), String> {
    // The name is sent as saved, and one with outer spaces is no valid HTTP header name.
    let padded =
        |name: &str| name != name.trim() && name.trim().eq_ignore_ascii_case(API_KEY_HEADER);
    if endpoint
        .headers
        .iter()
        .flatten()
        .any(|(name, _)| padded(name))
    {
        return Err(format!(
            "Remove the spaces around the {API_KEY_HEADER} header name."
        ));
    }
    let mut keys = header_values(endpoint, API_KEY_HEADER);
    match (keys.next(), keys.next()) {
        (Some(key), None) if is_one_secret(key) => Ok(()),
        (None, _) => Err(format!(
            "servicenow_auth api_key needs an {API_KEY_HEADER} header."
        )),
        _ => Err(format!(
            "The {API_KEY_HEADER} header must be exactly one {{{{secrets.NAME}}}} reference and \
             nothing else."
        )),
    }
}

fn is_one_secret(text: &str) -> bool {
    matches!(
        parse_refs(text).as_deref(),
        Ok([token]) if token.start == 0 && token.end == text.len()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "{{secrets.SN_PW}}";

    fn destination(
        platform: &str,
        metadata: &[(&str, &str)],
        headers: &[(&str, &str)],
    ) -> Endpoint {
        let owned = |pairs: &[(&str, &str)]| {
            let pairs = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string()));
            pairs.collect()
        };
        Endpoint {
            url: "https://acme.service-now.com/api/now/table/incident".into(),
            destination_type: Some(platform.into()),
            metadata: owned(metadata),
            headers: Some(owned(headers)),
            ..Default::default()
        }
    }

    #[test]
    fn the_save_check_refuses_each_mixed_or_incomplete_sign_in() {
        let basic = [
            (AUTH_KEY, "basic"),
            (USERNAME_KEY, "abcd"),
            (PASSWORD_KEY, SECRET),
        ];
        let api_key = [(AUTH_KEY, "api_key")];
        let apikey_header = [(API_KEY_HEADER, "{{secrets.SN_KEY}}")];
        let plain_basic = [("Authorization", "Basic YWJjZDpwdw==")];
        let refused = |field: &str| Some(field.to_owned());
        for (case, platform, metadata, headers, expected) in [
            (
                "old plain Basic",
                "servicenow",
                &[][..],
                &plain_basic[..],
                None,
            ),
            (
                "basic with a secret",
                "servicenow",
                &basic[..],
                &[][..],
                None,
            ),
            (
                "api_key with its header",
                "servicenow",
                &api_key[..],
                &apikey_header[..],
                None,
            ),
            (
                "api_key with a mixed-case header name",
                "servicenow",
                &api_key[..],
                &[("X-SN-ApiKey", "{{secrets.SN_KEY}}")][..],
                None,
            ),
            (
                "api_key with a padded header name, which no request can carry",
                "servicenow",
                &api_key[..],
                &[("X-SN-ApiKey ", "{{secrets.SN_KEY}}")][..],
                refused("spaces"),
            ),
            (
                "a webhook may send x-sn-apikey",
                "webhook",
                &[][..],
                &apikey_header[..],
                None,
            ),
            (
                "oauth is not offered yet",
                "servicenow",
                &[(AUTH_KEY, "oauth")][..],
                &[][..],
                refused(AUTH_KEY),
            ),
            (
                "unknown method",
                "servicenow",
                &[(AUTH_KEY, "Basic")][..],
                &[][..],
                refused(AUTH_KEY),
            ),
            (
                "basic without a username",
                "servicenow",
                &[(AUTH_KEY, "basic"), (PASSWORD_KEY, SECRET)][..],
                &[][..],
                refused(USERNAME_KEY),
            ),
            (
                "basic with a colon in the username",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "svc:ops"),
                    (PASSWORD_KEY, SECRET),
                ][..],
                &[][..],
                refused(USERNAME_KEY),
            ),
            (
                "basic with a blank username",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, " "),
                    (PASSWORD_KEY, SECRET),
                ][..],
                &[][..],
                refused(USERNAME_KEY),
            ),
            (
                "basic with a reference as the username",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "{{secrets.SN_USER}}"),
                    (PASSWORD_KEY, SECRET),
                ][..],
                &[][..],
                refused(USERNAME_KEY),
            ),
            (
                "basic without a password",
                "servicenow",
                &[(AUTH_KEY, "basic"), (USERNAME_KEY, "abcd")][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "basic with a plain password",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "abcd"),
                    (PASSWORD_KEY, "hunter2"),
                ][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "basic with text around the reference",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "abcd"),
                    (PASSWORD_KEY, "x{{secrets.SN_PW}}"),
                ][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "basic with two references",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "abcd"),
                    (PASSWORD_KEY, "{{secrets.A}}{{secrets.B}}"),
                ][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "basic with a variable",
                "servicenow",
                &[
                    (AUTH_KEY, "basic"),
                    (USERNAME_KEY, "abcd"),
                    (PASSWORD_KEY, "{{vars.PW}}"),
                ][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "basic and an Authorization header",
                "servicenow",
                &basic[..],
                &[("authorization", "Basic YWJjZDpwdw==")][..],
                refused("Authorization"),
            ),
            (
                "basic and an x-sn-apikey header",
                "servicenow",
                &basic[..],
                &[("X-SN-ApiKey", "{{secrets.SN_KEY}}")][..],
                refused(API_KEY_HEADER),
            ),
            (
                "api_key without its header",
                "servicenow",
                &api_key[..],
                &[][..],
                refused(API_KEY_HEADER),
            ),
            (
                "api_key with a typed key",
                "servicenow",
                &api_key[..],
                &[(API_KEY_HEADER, "abc123")][..],
                refused(API_KEY_HEADER),
            ),
            (
                "api_key with an empty key",
                "servicenow",
                &api_key[..],
                &[(API_KEY_HEADER, "")][..],
                refused(API_KEY_HEADER),
            ),
            (
                "api_key with text around the reference",
                "servicenow",
                &api_key[..],
                &[(API_KEY_HEADER, "key {{secrets.SN_KEY}}")][..],
                refused(API_KEY_HEADER),
            ),
            (
                "api_key with a password",
                "servicenow",
                &[(AUTH_KEY, "api_key"), (PASSWORD_KEY, SECRET)][..],
                &apikey_header[..],
                refused(PASSWORD_KEY),
            ),
            (
                "api_key with a username",
                "servicenow",
                &[(AUTH_KEY, "api_key"), (USERNAME_KEY, "abcd")][..],
                &apikey_header[..],
                refused(USERNAME_KEY),
            ),
            (
                "a password without a method",
                "servicenow",
                &[(PASSWORD_KEY, SECRET)][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
            (
                "sign-in keys on another platform",
                "pagerduty",
                &[(AUTH_KEY, "basic")][..],
                &[][..],
                refused(AUTH_KEY),
            ),
            (
                "a password on another platform",
                "webhook",
                &[(PASSWORD_KEY, SECRET)][..],
                &[][..],
                refused(PASSWORD_KEY),
            ),
        ] {
            let result = check(&destination(platform, metadata, headers));
            match expected {
                None => assert_eq!(result, Ok(()), "{case}"),
                Some(field) => {
                    let message = result.expect_err(case);
                    assert!(message.contains(&field), "{case}: {message}");
                }
            }
        }
    }

    #[test]
    fn a_send_is_signed_only_once_every_ref_is_resolved() {
        let basic = |password| {
            [
                (AUTH_KEY, "basic"),
                (USERNAME_KEY, "abcd"),
                (PASSWORD_KEY, password),
            ]
        };
        let named = [(AUTH_KEY, "basic"), (USERNAME_KEY, "abcd")];
        let api_key = [(AUTH_KEY, "api_key")];
        let authorization = ("Authorization", "Basic YWJjZDpwdw==");
        for (case, platform, metadata, headers, expected) in [
            (
                "no sign-in keeps its own headers, refs included",
                "servicenow",
                &[][..],
                &[("X-Key", SECRET)][..],
                Ok(None),
            ),
            (
                "a webhook has no sign-in",
                "webhook",
                &api_key[..],
                &[][..],
                Ok(None),
            ),
            (
                "basic after the store signed it",
                "servicenow",
                &named[..],
                &[authorization][..],
                Ok(Some(SignIn::Basic)),
            ),
            (
                "basic whose ref was kept literally",
                "servicenow",
                &basic(SECRET)[..],
                &[][..],
                Err(()),
            ),
            (
                "basic with no credential",
                "servicenow",
                &named[..],
                &[][..],
                Err(()),
            ),
            (
                "basic beside a literal ref",
                "servicenow",
                &named[..],
                &[authorization, ("X-Extra", SECRET)][..],
                Err(()),
            ),
            (
                "a resolved API key",
                "servicenow",
                &api_key[..],
                &[("X-SN-ApiKey", "key-1234")][..],
                Ok(Some(SignIn::ApiKey)),
            ),
            (
                "an API key kept literally",
                "servicenow",
                &api_key[..],
                &[(API_KEY_HEADER, SECRET)][..],
                Err(()),
            ),
            (
                "an empty API key",
                "servicenow",
                &api_key[..],
                &[(API_KEY_HEADER, "")][..],
                Err(()),
            ),
            (
                "an unknown method",
                "servicenow",
                &[(AUTH_KEY, "oauth")][..],
                &[authorization][..],
                Err(()),
            ),
        ] {
            let result = signed(&destination(platform, metadata, headers));
            assert_eq!(result.map_err(|_| ()), expected, "{case}");
        }
        for (password, expected) in [("p:w", Some("abcd:p:w")), (SECRET, None), ("", None)] {
            let endpoint = destination("servicenow", &basic(password), &[]);
            let credential = basic_credential(&endpoint);
            assert_eq!(credential.as_ref().map(|c| c.as_str()), expected);
        }
    }
}
