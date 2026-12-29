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

//! The AI toolset presets, embedded from `config/prebuilt-ai-toolsets.json` and never read from
//! disk.

use std::{
    collections::{BTreeMap, HashSet},
    sync::LazyLock,
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use crate::{
    meta::oncall::confidence::{ToolClassRule, validate_tool_classes},
    utils::ssrf_guard::is_always_blocked_host,
};

const PRESETS_JSON: &str = include_str!("../../../config/prebuilt-ai-toolsets.json");
const KIND: &str = "mcp";
const MAX_GLOB_CHARS: usize = 128;
/// `_meta` key-value keys of the installation's toolset OAuth apps; the key-value API refuses them.
pub const SHARED_APPS_KV_NAMESPACE: &str = "ai_toolsets/";

static PRESETS: LazyLock<PrebuiltAiToolsets> = LazyLock::new(|| load(PRESETS_JSON));

/// The shipped presets: the file's revision and every entry that validated.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct PrebuiltAiToolsets {
    pub revision: u32,
    pub presets: Vec<PrebuiltAiToolset>,
}

/// One preset; `fields` holds what it fills in (URL template, headers, tool lists, ...).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PrebuiltAiToolset {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub revision: u32,
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

impl PrebuiltAiToolset {
    /// The MCP URL with every param at its default; `None` when one has no default.
    pub fn default_mcp_url(&self) -> Option<String> {
        let mut url = self.fields.get("url_template")?.as_str()?.to_string();
        let params = self.fields.get("params").and_then(Value::as_array);
        for param in params.into_iter().flatten() {
            let name = param.get("name")?.as_str()?;
            let default = param.get("default").and_then(Value::as_str);
            url = url.replace(&format!("{{{name}}}"), default?);
        }
        (!url.contains(['{', '}'])).then_some(url)
    }

    fn validate(&self) -> Result<(), String> {
        if self.kind != KIND {
            return Err(format!("unknown kind '{}'", self.kind));
        }
        for key in ["allowed_tools", "blocked_tools", "write_tools"] {
            for glob in self.strings(key)? {
                let chars = glob.chars().count();
                if chars == 0
                    || chars > MAX_GLOB_CHARS
                    || glob.chars().any(|c| c.is_whitespace() || c.is_control())
                {
                    return Err(format!("`{key}` entry '{glob}' is not a valid tool glob"));
                }
            }
        }
        if let Some(rules) = self.fields.get("tool_classes") {
            let rules: Vec<ToolClassRule> = serde_json::from_value(rules.clone())
                .map_err(|e| format!("`tool_classes`: {e}"))?;
            validate_tool_classes(&rules)?;
        }
        // The pre-`auth_options` fields would be ignored, so a stale entry fails loudly.
        for old in ["auth", "headers"] {
            if self.fields.contains_key(old) {
                return Err(format!("`{old}` is replaced by `auth_options`"));
            }
        }
        self.validate_auth_options()
    }

    fn auth_options(&self) -> Result<Vec<PresetAuth>, String> {
        let options = self
            .fields
            .get("auth_options")
            .ok_or("`auth_options` is missing")?;
        serde_json::from_value(options.clone()).map_err(|e| format!("`auth_options`: {e}"))
    }

    fn validate_auth_options(&self) -> Result<(), String> {
        let options = self.auth_options()?;
        if options.is_empty() {
            return Err("`auth_options` is empty".to_string());
        }
        let mut seen = HashSet::new();
        for option in &options {
            if !seen.insert(option.kind.as_str()) {
                return Err(format!("`auth_options` repeats type '{}'", option.kind));
            }
            option.validate()?;
        }
        Ok(())
    }

    fn strings(&self, key: &str) -> Result<Vec<String>, String> {
        match self.fields.get(key) {
            None => Ok(Vec::new()),
            Some(v) => serde_json::from_value(v.clone()).map_err(|e| format!("`{key}`: {e}")),
        }
    }

    /// The authorization-code defaults, when the preset offers that method.
    pub fn oauth_authorization_code(&self) -> Option<PresetOAuthCode> {
        self.auth_options()
            .ok()?
            .into_iter()
            .find(|option| option.kind == "oauth_authorization_code")
            .map(|option| PresetOAuthCode {
                authorize_url: option.authorize_url,
                token_url: option.token_url,
                scope: option.scope,
                error_codes: option.error_codes.unwrap_or_default(),
            })
    }

    /// Whether the preset offers a static token (a `headers` method).
    pub fn offers_static_token(&self) -> bool {
        self.auth_options()
            .is_ok_and(|options| options.iter().any(|option| option.kind == "headers"))
    }

    /// The authorization-code defaults when the preset can share one installation app: it
    /// offers no static token, has both URLs, and renders a default MCP URL.
    pub fn shareable_oauth_code(&self) -> Option<PresetOAuthCode> {
        let code = self.oauth_authorization_code()?;
        let complete = code.authorize_url.is_some() && code.token_url.is_some();
        (!self.offers_static_token() && complete && self.default_mcp_url().is_some())
            .then_some(code)
    }
}

/// What a preset fills in for the OAuth authorization-code method; each part may be absent.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PresetOAuthCode {
    pub authorize_url: Option<String>,
    pub token_url: Option<String>,
    pub scope: Option<String>,
    /// The vendor's own token-endpoint `error` codes for a refused refresh, by what they mean.
    pub error_codes: BTreeMap<String, RefusalState>,
}

/// What a refused token refresh means for the connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalState {
    /// The grant is gone; someone has to sign in again.
    ReconnectRequired,
    /// The app or its credentials are wrong; retrying won't help until an admin fixes them.
    Failed,
}

/// One way a preset offers to authenticate; it carries no secret.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresetAuth {
    #[serde(rename = "type")]
    kind: String,
    headers: Option<Vec<PresetHeader>>,
    token_url: Option<String>,
    authorize_url: Option<String>,
    scope: Option<String>,
    error_codes: Option<BTreeMap<String, RefusalState>>,
}

impl PresetAuth {
    fn validate(&self) -> Result<(), String> {
        if self.kind != "headers" && self.headers.is_some() {
            return Err(format!(
                "`auth_options` type '{}' takes no `headers`",
                self.kind
            ));
        }
        if self.kind != "oauth_authorization_code" && self.error_codes.is_some() {
            return Err(format!(
                "`auth_options` type '{}' takes no `error_codes`",
                self.kind
            ));
        }
        match self.kind.as_str() {
            "headers" => {
                if self.token_url.is_some() || self.authorize_url.is_some() || self.scope.is_some()
                {
                    return Err("`auth_options` type 'headers' takes only `headers`".to_string());
                }
                match self.headers.as_deref() {
                    Some(headers) if !headers.is_empty() => {
                        if headers.iter().any(|h| h.name.trim().is_empty()) {
                            return Err("`auth_options` has a header without a name".to_string());
                        }
                        Ok(())
                    }
                    _ => Err("`auth_options` type 'headers' needs `headers`".to_string()),
                }
            }
            "oauth_client_credentials" => {
                if self.authorize_url.is_some() || self.scope.is_some() {
                    return Err("`auth_options` takes only `token_url` for this type".to_string());
                }
                let url = self
                    .token_url
                    .as_deref()
                    .ok_or("`auth_options.token_url` is missing")?;
                check_public_https("token_url", url)
            }
            // Both URLs stay optional: a preset for a per-customer host leaves them to the admin.
            "oauth_authorization_code" => {
                // A refusal's code is matched trimmed, so a blank or padded one would never match.
                let codes = self.error_codes.iter().flatten();
                if codes
                    .map(|(code, _)| code)
                    .any(|c| c.is_empty() || c.trim() != c)
                {
                    return Err("`auth_options.error_codes` has a blank or padded code".to_string());
                }
                for (name, url) in [
                    ("token_url", &self.token_url),
                    ("authorize_url", &self.authorize_url),
                ] {
                    if let Some(url) = url {
                        check_public_https(name, url)?;
                    }
                }
                Ok(())
            }
            other => Err(format!("`auth_options` has unknown type '{other}'")),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresetHeader {
    name: String,
    #[serde(rename = "placeholder")]
    _placeholder: Option<String>,
}

// Each entry is read on its own, so one malformed entry can't take the valid ones with it.
#[derive(Deserialize)]
struct RawFile {
    revision: u32,
    presets: Vec<Value>,
}

/// The shipped presets; an entry that fails its checks is left out with an error log.
pub fn prebuilt_ai_toolsets() -> &'static PrebuiltAiToolsets {
    &PRESETS
}

fn load(json: &str) -> PrebuiltAiToolsets {
    let raw: RawFile = match serde_json::from_str(json) {
        Ok(raw) => raw,
        Err(e) => {
            log::error!("[AI_TOOLSETS] prebuilt-ai-toolsets.json is unreadable: {e}");
            return PrebuiltAiToolsets::default();
        }
    };
    let mut seen = HashSet::new();
    let presets = raw
        .presets
        .into_iter()
        .enumerate()
        .filter_map(|(i, entry)| {
            let id = entry.get("id").and_then(Value::as_str).map(str::to_string);
            let checked = serde_json::from_value::<PrebuiltAiToolset>(entry)
                .map_err(|e| e.to_string())
                .and_then(|preset| {
                    if !seen.insert(preset.id.clone()) {
                        return Err("duplicate id".to_string());
                    }
                    preset.validate().map(|_| preset)
                });
            checked
                .map_err(|e| {
                    let name = id.unwrap_or_else(|| format!("#{i}"));
                    log::error!("[AI_TOOLSETS] preset '{name}' skipped: {e}");
                })
                .ok()
        })
        .collect();
    PrebuiltAiToolsets {
        revision: raw.revision,
        presets,
    }
}

fn check_public_https(name: &str, value: &str) -> Result<(), String> {
    let url = url::Url::parse(value).map_err(|e| format!("`auth_options.{name}`: {e}"))?;
    match url.host_str() {
        Some(host) if url.scheme() == "https" && !is_always_blocked_host(host) => Ok(()),
        _ => Err(format!(
            "`auth_options.{name}` must be an https URL of a public host"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADERS: &str = r#"{"type": "headers", "headers": [{"name": "Authorization"}]}"#;

    #[test]
    fn every_shipped_preset_is_valid_and_unique() {
        let file: PrebuiltAiToolsets = serde_json::from_str(PRESETS_JSON).unwrap();
        let mut ids = HashSet::new();
        for preset in &file.presets {
            assert!(ids.insert(&preset.id), "duplicate id {}", preset.id);
            preset
                .validate()
                .unwrap_or_else(|e| panic!("{}: {e}", preset.id));
        }
        let loaded = prebuilt_ai_toolsets();
        assert_eq!(loaded.presets.len(), file.presets.len());
        let ids: Vec<&str> = loaded.presets.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "datadog",
                "dynatrace",
                "grafana",
                "github",
                "gitlab",
                "linear",
                "jira",
                "confluence",
                "argocd",
                "slack",
                "pagerduty",
                "servicenow",
                "kubernetes"
            ]
        );
        assert_eq!(loaded.revision, 6);
        assert!(
            loaded
                .presets
                .iter()
                .all(|p| { !p.fields.contains_key("auth") && !p.fields.contains_key("headers") })
        );
    }

    #[test]
    fn the_oauth_accessor_and_default_url_read_what_a_shared_app_needs() {
        let preset = |id: &str| {
            prebuilt_ai_toolsets()
                .presets
                .iter()
                .find(|p| p.id == id)
                .unwrap()
        };
        let slack = preset("slack");
        let code = slack.oauth_authorization_code().unwrap();
        assert!(code.authorize_url.is_some() && code.token_url.is_some() && code.scope.is_some());
        assert_eq!(
            slack.default_mcp_url().as_deref(),
            Some("https://mcp.slack.com/mcp")
        );
        assert_eq!(
            preset("pagerduty").default_mcp_url().as_deref(),
            Some("https://mcp.pagerduty.com/mcp?tool_groups=full-tools")
        );
        // ServiceNow leaves its URLs and its instance name to the org.
        let servicenow = preset("servicenow");
        let code = servicenow.oauth_authorization_code().unwrap();
        assert!(code.authorize_url.is_none() && code.token_url.is_none());
        assert_eq!(servicenow.default_mcp_url(), None);
        let mut shareable: Vec<&str> = prebuilt_ai_toolsets()
            .presets
            .iter()
            .filter(|p| p.shareable_oauth_code().is_some())
            .map(|p| p.id.as_str())
            .collect();
        shareable.sort_unstable();
        assert_eq!(shareable, ["pagerduty", "slack"]);
        // A preset that offers a token connects without an administrator, so it is never shared.
        for id in ["github", "gitlab", "linear"] {
            assert!(preset(id).offers_static_token());
            assert!(preset(id).oauth_authorization_code().is_some());
            assert!(preset(id).shareable_oauth_code().is_none(), "{id}");
        }
        assert!(!slack.offers_static_token());
        assert!(preset("datadog").oauth_authorization_code().is_none());
        assert!(preset("dynatrace").oauth_authorization_code().is_none());
    }

    #[test]
    fn presets_list_exact_tools_and_keep_writes_allowed() {
        // The first presets ship read-only with globs; they predate the exact-name rule.
        const LEGACY_READ_ONLY: [&str; 3] = ["datadog", "dynatrace", "grafana"];
        let mut with_writes = 0;
        for preset in &prebuilt_ai_toolsets().presets {
            if LEGACY_READ_ONLY.contains(&preset.id.as_str()) {
                continue;
            }
            let writes = preset.strings("write_tools").unwrap();
            let allowed = preset.strings("allowed_tools").unwrap();
            for tool in &allowed {
                assert!(
                    !tool.contains(['*', '?', '[']),
                    "{}: allowed tool '{tool}' is a glob",
                    preset.id
                );
            }
            with_writes += usize::from(!writes.is_empty());
            for tool in &writes {
                assert!(
                    allowed.contains(tool),
                    "{}: write tool '{tool}' is not allowed",
                    preset.id
                );
            }
        }
        assert!(with_writes > 0, "no preset with write tools was checked");
    }

    fn options(options: &str) -> Vec<PrebuiltAiToolset> {
        load(&format!(
            r#"{{"revision": 1, "presets": [
                {{"id": "a", "kind": "mcp", "label": "A", "revision": 1, "auth_options": {options}}}
            ]}}"#
        ))
        .presets
    }

    fn kinds(preset: &PrebuiltAiToolset) -> Vec<String> {
        let options = preset.auth_options().unwrap();
        options.into_iter().map(|o| o.kind).collect()
    }

    fn option_types(id: &str) -> Vec<String> {
        let preset = prebuilt_ai_toolsets().presets.iter().find(|p| p.id == id);
        kinds(preset.unwrap())
    }

    #[test]
    fn a_preset_s_docs_url_passes_through_to_the_response() {
        let file = load(&format!(
            r#"{{"revision": 1, "presets": [
                {{"id": "a", "kind": "mcp", "label": "A", "revision": 1,
                 "auth_options": [{HEADERS}],
                 "docs_url": "https://example.com/docs/a/"}}
            ]}}"#
        ));
        let json = serde_json::to_value(&file.presets[0]).unwrap();
        assert_eq!(json["docs_url"], "https://example.com/docs/a/");
    }

    #[test]
    fn every_preset_lists_its_methods_in_order() {
        let both = ["headers", "oauth_client_credentials"];
        let with_code = ["headers", "oauth_authorization_code"];
        let expected: [(&str, &[&str]); 13] = [
            ("datadog", &["headers"]),
            ("dynatrace", &both),
            ("grafana", &["headers"]),
            ("github", &with_code),
            ("gitlab", &with_code),
            ("linear", &with_code),
            ("jira", &both),
            ("confluence", &both),
            ("argocd", &["headers"]),
            ("slack", &["oauth_authorization_code"]),
            ("pagerduty", &["oauth_authorization_code"]),
            ("servicenow", &["oauth_authorization_code"]),
            ("kubernetes", &["headers"]),
        ];
        assert_eq!(expected.len(), prebuilt_ai_toolsets().presets.len());
        for (id, types) in expected {
            assert_eq!(option_types(id), types, "{id}");
        }
    }

    #[test]
    fn existing_presets_keep_their_headers_and_client_credentials() {
        let loaded = prebuilt_ai_toolsets();
        let first = |id: &str, index: usize| {
            let preset = loaded.presets.iter().find(|p| p.id == id).unwrap();
            preset.fields["auth_options"][index].clone()
        };
        assert_eq!(
            first("dynatrace", 0),
            serde_json::json!({
                "type": "headers",
                "headers": [{
                    "name": "Authorization",
                    "placeholder": "Bearer <platform token with read scopes only>"
                }]
            })
        );
        assert_eq!(
            first("dynatrace", 1),
            serde_json::json!({
                "type": "oauth_client_credentials",
                "token_url": "https://sso.dynatrace.com/sso/oauth2/token"
            })
        );
        for id in ["jira", "confluence"] {
            assert_eq!(
                first(id, 1),
                serde_json::json!({
                    "type": "oauth_client_credentials",
                    "token_url": "https://auth.atlassian.com/oauth/token"
                })
            );
            assert_eq!(first(id, 0)["headers"][0]["name"], "Authorization");
        }
        let argocd = first("argocd", 0);
        assert_eq!(argocd["headers"][1]["name"], "x-argocd-api-token");
    }

    #[test]
    fn the_accessor_returns_each_preset_s_authorization_code_defaults() {
        let loaded = prebuilt_ai_toolsets();
        // The refusal codes have their own test.
        let code = |id: &str| {
            let preset = loaded.presets.iter().find(|p| p.id == id).unwrap();
            let code = preset.oauth_authorization_code()?;
            Some(PresetOAuthCode {
                error_codes: BTreeMap::new(),
                ..code
            })
        };
        for id in [
            "datadog",
            "dynatrace",
            "grafana",
            "jira",
            "confluence",
            "argocd",
        ] {
            assert_eq!(code(id), None, "{id}");
        }
        let defaults = |authorize: &str, token: &str, scope: &str| {
            Some(PresetOAuthCode {
                authorize_url: Some(authorize.to_string()),
                token_url: Some(token.to_string()),
                scope: Some(scope.to_string()),
                ..Default::default()
            })
        };
        assert_eq!(
            code("github"),
            defaults(
                "https://github.com/login/oauth/authorize",
                "https://github.com/login/oauth/access_token",
                "repo"
            )
        );
        assert_eq!(
            code("gitlab"),
            defaults(
                "https://gitlab.com/oauth/authorize",
                "https://gitlab.com/oauth/token",
                "mcp"
            )
        );
        assert_eq!(
            code("linear"),
            defaults(
                "https://linear.app/oauth/authorize",
                "https://api.linear.app/oauth/token",
                "read,write"
            )
        );
        assert_eq!(
            code("slack").unwrap().token_url.as_deref(),
            Some("https://slack.com/api/oauth.v2.user.access")
        );
        assert!(code("pagerduty").unwrap().scope.is_some());
        // The admin supplies the per-instance URLs.
        assert_eq!(
            code("servicenow"),
            Some(PresetOAuthCode {
                scope: Some("mcp_server".to_string()),
                ..Default::default()
            })
        );
    }

    #[test]
    fn slack_and_github_map_their_own_refusal_codes_and_the_rest_map_none() {
        use RefusalState::{Failed, ReconnectRequired};
        let codes = |id: &str| {
            let preset = prebuilt_ai_toolsets().presets.iter().find(|p| p.id == id);
            preset
                .unwrap()
                .oauth_authorization_code()
                .unwrap()
                .error_codes
        };
        let map = |pairs: &[(&str, RefusalState)]| -> BTreeMap<String, RefusalState> {
            pairs.iter().map(|(c, s)| (c.to_string(), *s)).collect()
        };
        assert_eq!(
            codes("slack"),
            map(&[
                ("invalid_refresh_token", ReconnectRequired),
                ("invalid_client_id", Failed),
                ("bad_client_secret", Failed),
            ])
        );
        assert_eq!(
            codes("github"),
            map(&[
                ("bad_refresh_token", ReconnectRequired),
                ("incorrect_client_credentials", Failed),
            ])
        );
        for id in ["gitlab", "linear", "pagerduty", "servicenow"] {
            assert!(codes(id).is_empty(), "{id}");
        }
    }

    #[test]
    fn refusal_codes_take_only_known_states_and_only_on_the_authorization_code_method() {
        let one = |auth: &str| options(&format!("[{auth}]"));
        let loaded = one(r#"{"type": "oauth_authorization_code",
                "error_codes": {"gone": "reconnect_required", "wrong_app": "failed"}}"#);
        let codes = loaded[0].oauth_authorization_code().unwrap().error_codes;
        assert_eq!(codes["gone"], RefusalState::ReconnectRequired);
        assert_eq!(codes["wrong_app"], RefusalState::Failed);
        for auth in [
            r#"{"type": "oauth_authorization_code", "error_codes": {"x": "retry"}}"#,
            r#"{"type": "oauth_authorization_code", "error_codes": {"x": "Failed"}}"#,
            r#"{"type": "oauth_authorization_code", "error_codes": {"x": 1}}"#,
            r#"{"type": "oauth_authorization_code", "error_codes": ["x"]}"#,
            r#"{"type": "oauth_authorization_code", "error_codes": {"": "failed"}}"#,
            r#"{"type": "oauth_authorization_code", "error_codes": {" x": "failed"}}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "error_codes": {"x": "failed"}}"#,
            r#"{"type": "headers", "headers": [{"name": "A"}], "error_codes": {"x": "failed"}}"#,
        ] {
            assert!(one(auth).is_empty(), "{auth}");
        }
    }

    #[test]
    fn the_list_accepts_each_method_alone_and_together() {
        let credentials =
            r#"{"type": "oauth_client_credentials", "token_url": "https://sso.example.com/t"}"#;
        let code = r#"{"type": "oauth_authorization_code"}"#;
        for list in [
            format!("[{HEADERS}]"),
            format!("[{credentials}]"),
            format!("[{code}]"),
            format!("[{HEADERS}, {credentials}]"),
            format!("[{code}, {HEADERS}]"),
            format!("[{HEADERS}, {credentials}, {code}]"),
        ] {
            assert_eq!(options(&list).len(), 1, "{list}");
        }
        let preset = &options(&format!("[{code}, {HEADERS}]"))[0];
        assert_eq!(
            kinds(preset),
            ["oauth_authorization_code", "headers"],
            "the first entry stays first"
        );
    }

    #[test]
    fn the_list_refuses_an_empty_unknown_or_repeated_method() {
        let credentials =
            r#"{"type": "oauth_client_credentials", "token_url": "https://sso.example.com/t"}"#;
        for list in [
            "[]".to_string(),
            r#"{"type": "headers"}"#.to_string(),
            r#"[{"type": "aws_federated"}]"#.to_string(),
            format!("[{HEADERS}, {HEADERS}]"),
            format!("[{credentials}, {HEADERS}, {credentials}]"),
            r#"[{"type": "oauth_authorization_code"}, {"type": "oauth_authorization_code"}]"#
                .to_string(),
            r#"[{"type": "headers"}]"#.to_string(),
            r#"[{"type": "headers", "headers": []}]"#.to_string(),
            r#"[{"type": "headers", "headers": [{"name": " "}]}]"#.to_string(),
            r#"[{"type": "headers", "headers": [{"name": "A"}], "token_url": "https://a.example/t"}]"#
                .to_string(),
            r#"[{"type": "oauth_authorization_code", "headers": [{"name": "A"}]}]"#.to_string(),
        ] {
            assert!(options(&list).is_empty(), "{list}");
        }
        let stale = load(
            r#"{"revision": 1, "presets": [{"id": "a", "kind": "mcp", "label": "A", "revision": 1,
                "headers": [{"name": "A"}], "auth_options": [{"type": "oauth_authorization_code"}]}]}"#,
        );
        assert!(stale.presets.is_empty());
        let missing = load(
            r#"{"revision": 1, "presets": [{"id": "a", "kind": "mcp", "label": "A", "revision": 1}]}"#,
        );
        assert!(missing.presets.is_empty());
    }

    #[test]
    fn a_method_s_urls_and_secrets_are_checked() {
        let one = |auth: &str| options(&format!("[{auth}]")).len();
        for auth in [
            r#"{"type": "oauth_client_credentials"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "http://sso.example.com/t"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://127.0.0.1/t"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "client_secret": "s"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "authorize_url": "https://a.example/a"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "scope": "x"}"#,
            r#"{"type": "oauth_authorization_code", "authorize_url": "http://a.example/auth"}"#,
            r#"{"type": "oauth_authorization_code", "token_url": "https://169.254.169.254/token"}"#,
            r#"{"type": "oauth_authorization_code", "authorize_url": "not a url"}"#,
            r#"{"type": "oauth_authorization_code", "client_id": "id"}"#,
            r#"{"type": "oauth_authorization_code", "client_secret": "s"}"#,
        ] {
            assert_eq!(one(auth), 0, "{auth}");
        }
        for auth in [
            r#"{"type": "oauth_authorization_code", "authorize_url": "https://a.example/auth", "token_url": "https://a.example/token", "scope": "read write"}"#,
            r#"{"type": "oauth_authorization_code", "scope": "mcp_server"}"#,
        ] {
            assert_eq!(one(auth), 1, "{auth}");
        }
    }

    #[test]
    fn an_invalid_or_duplicate_entry_is_skipped_not_fatal() {
        let file = load(
            r#"{"revision": 2, "presets": [
                {"id": "a", "kind": "mcp", "label": "A", "revision": 1, "auth_options": [{"type": "oauth_authorization_code"}]},
                {"id": "a", "kind": "mcp", "label": "A again", "revision": 1, "auth_options": [{"type": "oauth_authorization_code"}]},
                {"id": "b", "kind": "teleport", "label": "B", "revision": 1},
                {"id": "c", "kind": "mcp", "label": "C", "revision": 1, "auth_options": [{"type": "oauth_authorization_code"}],
                 "tool_classes": [{"tool": "x", "class": "logs", "args": {"q": "("}}]},
                {"id": "d", "kind": "mcp", "label": "D", "revision": 1, "auth_options": [{"type": "oauth_authorization_code"}], "allowed_tools": ["a b"]},
                {"id": "e", "kind": "mcp", "revision": 1},
                {"id": "f", "kind": "mcp", "label": "F", "revision": "2"},
                "not an object",
                {"id": "g", "kind": "cli", "label": "G", "revision": 1},
                {"id": "h", "kind": "mcp", "label": "H", "revision": 1, "auth_options": [{"type": "oauth_authorization_code"}]}
            ]}"#,
        );
        assert_eq!(file.revision, 2);
        let ids: Vec<&str> = file.presets.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            ["a", "h"],
            "malformed siblings don't take valid entries with them"
        );
        assert!(load("not json").presets.is_empty());
    }
}
