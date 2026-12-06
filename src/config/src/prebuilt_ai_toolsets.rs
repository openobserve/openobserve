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

use std::{collections::HashSet, sync::LazyLock};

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
    /// The preset's authorization-code defaults; `None` when it offers no such sign-in.
    pub fn oauth_authorization_code(&self) -> Option<PresetOAuthCode> {
        let auth = self.fields.get("auth")?;
        if auth.get("type")?.as_str()? != "oauth_authorization_code" {
            return None;
        }
        let text = |key: &str| auth.get(key)?.as_str().map(str::to_string);
        Some(PresetOAuthCode {
            authorize_url: text("authorize_url"),
            token_url: text("token_url"),
            scope: text("scope"),
        })
    }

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
        if let Some(auth) = self.fields.get("auth") {
            let auth: PresetAuth =
                serde_json::from_value(auth.clone()).map_err(|e| format!("`auth`: {e}"))?;
            auth.validate()?;
        }
        Ok(())
    }

    fn strings(&self, key: &str) -> Result<Vec<String>, String> {
        match self.fields.get(key) {
            None => Ok(Vec::new()),
            Some(v) => serde_json::from_value(v.clone()).map_err(|e| format!("`{key}`: {e}")),
        }
    }
}

/// What a preset fills in for an OAuth authorization-code app; each part is optional.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PresetOAuthCode {
    pub authorize_url: Option<String>,
    pub token_url: Option<String>,
    pub scope: Option<String>,
}

/// The credential type a preset offers next to its `headers`; it carries no secret.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PresetAuth {
    #[serde(rename = "type")]
    kind: String,
    token_url: Option<String>,
    authorize_url: Option<String>,
    scope: Option<String>,
}

impl PresetAuth {
    fn validate(&self) -> Result<(), String> {
        match self.kind.as_str() {
            "oauth_client_credentials" => {
                if self.authorize_url.is_some() || self.scope.is_some() {
                    return Err("`auth` takes only `token_url` for this type".to_string());
                }
                let url = self
                    .token_url
                    .as_deref()
                    .ok_or("`auth.token_url` is missing")?;
                check_public_https("token_url", url)
            }
            // Both URLs stay optional: a preset for a per-customer host leaves them to the admin.
            "oauth_authorization_code" => {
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
            other => Err(format!("`auth` has unknown type '{other}'")),
        }
    }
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
    let url = url::Url::parse(value).map_err(|e| format!("`auth.{name}`: {e}"))?;
    match url.host_str() {
        Some(host) if url.scheme() == "https" && !is_always_blocked_host(host) => Ok(()),
        _ => Err(format!(
            "`auth.{name}` must be an https URL of a public host"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
                "servicenow"
            ]
        );
        assert_eq!(loaded.revision, 4);
        let dynatrace = &loaded.presets[1];
        assert_eq!(dynatrace.revision, 2);
        assert_eq!(
            dynatrace.fields["auth"],
            serde_json::json!({
                "type": "oauth_client_credentials",
                "token_url": "https://sso.dynatrace.com/sso/oauth2/token"
            })
        );
        assert!(dynatrace.fields.contains_key("headers"));
        assert!(!loaded.presets[0].fields.contains_key("auth"));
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

    #[test]
    fn a_preset_s_docs_url_passes_through_to_the_response() {
        let file = load(
            r#"{"revision": 1, "presets": [
                {"id": "a", "kind": "mcp", "label": "A", "revision": 1,
                 "docs_url": "https://example.com/docs/a/"}
            ]}"#,
        );
        let json = serde_json::to_value(&file.presets[0]).unwrap();
        assert_eq!(json["docs_url"], "https://example.com/docs/a/");
    }

    #[test]
    fn the_oauth_presets_ship_the_auth_code_flow() {
        let loaded = prebuilt_ai_toolsets();
        let auth = |id: &str| {
            let preset = loaded.presets.iter().find(|p| p.id == id).unwrap();
            preset.fields["auth"].clone()
        };
        assert_eq!(auth("slack")["type"], "oauth_authorization_code");
        assert_eq!(auth("pagerduty")["type"], "oauth_authorization_code");
        let servicenow = auth("servicenow");
        assert_eq!(servicenow["type"], "oauth_authorization_code");
        assert!(servicenow.get("authorize_url").is_none());
        assert!(servicenow.get("token_url").is_none());
    }

    #[test]
    fn a_preset_s_auth_is_checked_and_never_carries_a_secret() {
        let preset = |auth: &str| {
            let file = load(&format!(
                r#"{{"revision": 1, "presets": [
                    {{"id": "a", "kind": "mcp", "label": "A", "revision": 1, "auth": {auth}}}
                ]}}"#
            ));
            file.presets.len()
        };
        let ok =
            r#"{"type": "oauth_client_credentials", "token_url": "https://sso.example.com/t"}"#;
        assert_eq!(preset(ok), 1);
        for auth in [
            r#"{"type": "headers", "token_url": "https://sso.example.com/t"}"#,
            r#"{"type": "oauth_client_credentials"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "http://sso.example.com/t"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://127.0.0.1/t"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "client_secret": "s"}"#,
        ] {
            assert_eq!(preset(auth), 0, "{auth}");
        }
    }

    #[test]
    fn an_authorization_code_auth_takes_optional_urls_and_a_scope() {
        let preset = |auth: &str| {
            let file = load(&format!(
                r#"{{"revision": 1, "presets": [
                    {{"id": "a", "kind": "mcp", "label": "A", "revision": 1, "auth": {auth}}}
                ]}}"#
            ));
            file.presets.len()
        };
        for auth in [
            r#"{"type": "oauth_authorization_code"}"#,
            r#"{"type": "oauth_authorization_code", "authorize_url": "https://a.example/auth", "token_url": "https://a.example/token", "scope": "read write"}"#,
            r#"{"type": "oauth_authorization_code", "scope": "mcp_server"}"#,
        ] {
            assert_eq!(preset(auth), 1, "{auth}");
        }
        for auth in [
            r#"{"type": "oauth_authorization_code", "authorize_url": "http://a.example/auth"}"#,
            r#"{"type": "oauth_authorization_code", "token_url": "https://169.254.169.254/token"}"#,
            r#"{"type": "oauth_authorization_code", "authorize_url": "not a url"}"#,
            r#"{"type": "oauth_authorization_code", "client_id": "id"}"#,
            r#"{"type": "oauth_authorization_code", "client_secret": "s"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "authorize_url": "https://a.example/a"}"#,
            r#"{"type": "oauth_client_credentials", "token_url": "https://a.example/t", "scope": "x"}"#,
        ] {
            assert_eq!(preset(auth), 0, "{auth}");
        }
    }

    #[test]
    fn an_invalid_or_duplicate_entry_is_skipped_not_fatal() {
        let file = load(
            r#"{"revision": 2, "presets": [
                {"id": "a", "kind": "mcp", "label": "A", "revision": 1},
                {"id": "a", "kind": "mcp", "label": "A again", "revision": 1},
                {"id": "b", "kind": "teleport", "label": "B", "revision": 1},
                {"id": "c", "kind": "mcp", "label": "C", "revision": 1,
                 "tool_classes": [{"tool": "x", "class": "logs", "args": {"q": "("}}]},
                {"id": "d", "kind": "mcp", "label": "D", "revision": 1, "allowed_tools": ["a b"]},
                {"id": "e", "kind": "mcp", "revision": 1},
                {"id": "f", "kind": "mcp", "label": "F", "revision": "2"},
                "not an object",
                {"id": "g", "kind": "cli", "label": "G", "revision": 1},
                {"id": "h", "kind": "mcp", "label": "H", "revision": 1}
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
