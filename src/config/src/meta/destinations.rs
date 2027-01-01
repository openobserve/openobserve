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

use std::fmt;

use hashbrown::HashMap;
use serde::{Deserialize, Serialize, Serializer, ser::SerializeMap};
use serde_json::Value;
use sha2::{Digest, Sha256};
use utoipa::ToSchema;

use crate::stats::MemorySize;

/// `Endpoint::destination_type` of a Jira destination.
pub const JIRA_DESTINATION_TYPE: &str = "jira";

/// Types whose sender builds its request URLs from `Endpoint::url` instead of posting to it as is.
const URL_DERIVING_TYPES: [&str; 3] = ["pagerduty", "opsgenie", "servicenow"];

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
#[serde(rename_all = "snake_case")]
pub struct Destination {
    pub id: Option<svix_ksuid::Ksuid>,
    pub org_id: String,
    pub name: String,
    pub module: Module,
}

impl Destination {
    pub fn is_alert_destinations(&self) -> bool {
        matches!(&self.module, Module::Alert { .. })
    }

    /// An opaque tag of the stored content, served as the `ETag`; equal content gives an equal tag.
    pub fn revision(&self) -> String {
        let mut value = serde_json::to_value(self).unwrap_or(Value::Null);
        // Header and metadata maps iterate at random.
        value.sort_all_objects();
        let digest = Sha256::digest(value.to_string().as_bytes());
        hex::encode(&digest[..16])
    }
}

impl MemorySize for Destination {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Destination>()
            + self.id.mem_size()
            + self.org_id.mem_size()
            + self.name.mem_size()
    }
}

#[derive(Serialize, Debug, Deserialize, Clone)]
#[serde(rename_all = "snake_case")]
pub enum Module {
    Alert {
        /// Optional template name. When None, the alert must specify a template
        /// at the alert level.
        #[serde(default)]
        #[serde(skip_serializing_if = "Option::is_none")]
        template: Option<String>,
        destination_type: DestinationType,
    },
    Pipeline {
        endpoint: Endpoint,
    },
}

impl Default for Module {
    fn default() -> Self {
        Module::Alert {
            template: None,
            destination_type: DestinationType::Http(Endpoint::default()),
        }
    }
}
impl std::fmt::Display for Module {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let s = match self {
            Module::Alert { .. } => "alert",
            Module::Pipeline { .. } => "pipeline",
        };
        write!(f, "{s}")
    }
}

#[derive(Serialize, Debug, Deserialize, Clone)]
#[serde(tag = "type")]
#[serde(rename_all = "snake_case")]
pub enum DestinationType {
    Http(Endpoint),
    Email(Email),
    Sns(AwsSns),
    SlackApp(SlackAppTarget),
}

impl Default for DestinationType {
    fn default() -> Self {
        DestinationType::Http(Endpoint::default())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Email {
    pub recipients: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq, Eq, Deserialize, Clone, Default)]
#[serde(default)]
pub struct Endpoint {
    pub url: String,
    #[serde(default)]
    pub method: HTTPType,
    #[serde(default)]
    pub skip_tls_verify: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_format: Option<HTTPOutputFormat>,
    /// Destination type (e.g., "openobserve", "splunk", "elasticsearch", "custom")
    #[serde(skip_serializing_if = "Option::is_none")]
    pub destination_type: Option<String>,
    #[serde(default)]
    pub metadata: HashMap<String, String>,
}

impl Endpoint {
    pub fn is_jira(&self) -> bool {
        self.destination_type.as_deref() == Some(JIRA_DESTINATION_TYPE)
    }

    /// Whether a sender appends paths or query to `url`, so a secret in it could reach other URLs.
    pub fn derives_request_urls(&self) -> bool {
        let named = |t: Option<&str>| t.is_some_and(|t| URL_DERIVING_TYPES.contains(&t));
        self.is_jira()
            || named(self.destination_type.as_deref())
            || named(self.metadata.get("render_format").map(String::as_str))
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct AwsSns {
    pub sns_topic_arn: String,
    pub aws_region: String,
}

/// A Slack app destination: posts through an installation's bot into one channel.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(default)]
pub struct SlackAppTarget {
    pub installation_id: String,
    pub channel_id: String,
    pub channel_name: String,
    pub buttons: bool,
    pub mention: MentionRule,
    pub refire_reuse_minutes: u32,
    pub auto_investigate: AutoInvestigate,
    pub shared_channel_confirmed: bool,
    pub oncall_room_confirmed: bool,
    /// Kept from a switch off a webhook destination so it can be switched back; never sent to.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub previous_webhook: Option<Endpoint>,
}

impl SlackAppTarget {
    pub const DEFAULT_REFIRE_REUSE_MINUTES: u32 = 30;
    pub const MAX_REFIRE_REUSE_MINUTES: u32 = 240;
}

impl Default for SlackAppTarget {
    fn default() -> Self {
        Self {
            installation_id: String::new(),
            channel_id: String::new(),
            channel_name: String::new(),
            buttons: true,
            mention: MentionRule::default(),
            refire_reuse_minutes: Self::DEFAULT_REFIRE_REUSE_MINUTES,
            auto_investigate: AutoInvestigate::default(),
            shared_channel_confirmed: false,
            oncall_room_confirmed: false,
            previous_webhook: None,
        }
    }
}

/// Who a repeat or a level-up mentions; `Default` is `@here` for critical and nobody otherwise.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MentionRule {
    #[default]
    Default,
    Here,
    Channel,
    None,
    #[serde(untagged)]
    Subteam {
        subteam_id: String,
        handle: String,
    },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AutoInvestigate {
    #[default]
    Off,
    Critical,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum HTTPType {
    #[default]
    POST,
    PUT,
    GET,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum HTTPOutputFormat {
    #[default]
    JSON,
    NDJSON,
    NestedEvent,
    ESBulk {
        index: String,
    },
    StringSeparated {
        separator: String,
    },
}

impl HTTPOutputFormat {
    pub fn get_content_type(&self) -> &'static str {
        match self {
            Self::JSON => "application/json",
            Self::NDJSON => "application/x-ndjson",
            Self::NestedEvent => "application/x-ndjson",
            Self::ESBulk { .. } => "application/x-ndjson",
            // this is not a json anymore, the handler must process it as a string
            Self::StringSeparated { .. } => "text/plain",
        }
    }

    pub fn get_body_from_data<T: AsRef<Value>>(
        &self,
        data: &[T],
        metadata: &HashMap<String, String>,
    ) -> Vec<u8> {
        let rows = data.iter().map(|row| DestinationRow {
            value: row.as_ref(),
            metadata,
        });
        let mut body = Vec::new();
        let separator = match self {
            Self::JSON => {
                serde_json::Serializer::new(&mut body)
                    .collect_seq(rows)
                    .expect("JSON values serialize into a byte vector");
                return body;
            }
            Self::StringSeparated { separator } => separator.as_bytes(),
            Self::NDJSON | Self::NestedEvent | Self::ESBulk { .. } => b"\n",
        };
        let action = match self {
            Self::ESBulk { index } => {
                Some(serde_json::json!({"index":{"_index":index}}).to_string())
            }
            _ => None,
        };
        for (i, row) in rows.enumerate() {
            if i > 0 {
                body.extend_from_slice(separator);
            }
            if let Some(action) = &action {
                body.extend_from_slice(action.as_bytes());
                body.push(b'\n');
            }
            if matches!(self, Self::NestedEvent) {
                body.extend_from_slice(br#"{"event":"#);
            }
            serde_json::to_writer(&mut body, &row)
                .expect("JSON values serialize into a byte vector");
            if matches!(self, Self::NestedEvent) {
                body.push(b'}');
            }
        }
        if action.is_some() {
            body.push(b'\n');
        }
        body
    }
}

struct DestinationRow<'a> {
    value: &'a Value,
    metadata: &'a HashMap<String, String>,
}

impl Serialize for DestinationRow<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let Some(object) = self.value.as_object().filter(|_| !self.metadata.is_empty()) else {
            return self.value.serialize(serializer);
        };
        let mut map = serializer.serialize_map(None)?;
        // Inserting into an ordered JSON object replaces a value without moving its key.
        for (key, value) in object {
            if let Some(replacement) = self.metadata.get(key) {
                map.serialize_entry(key, replacement)?;
            } else {
                map.serialize_entry(key, value)?;
            }
        }
        for (key, value) in self.metadata {
            if !object.contains_key(key) {
                map.serialize_entry(key, value)?;
            }
        }
        map.end()
    }
}

impl fmt::Display for HTTPType {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::POST => write!(f, "post"),
            Self::PUT => write!(f, "put"),
            Self::GET => write!(f, "get"),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Default, ToSchema)]
#[serde(default)]
#[serde(rename_all = "snake_case")]
pub struct Template {
    #[schema(value_type = Option<String>)]
    pub id: Option<svix_ksuid::Ksuid>,
    pub org_id: String,
    pub name: String,
    pub is_default: bool,
    #[serde(rename = "type")]
    pub template_type: TemplateType,
    pub body: String,
    #[serde(default)]
    pub kind: TemplateKind,
    /// The kinds this template is meant for; empty means every kind.
    #[serde(default)]
    #[schema(value_type = Vec<String>)]
    pub applies_to: Vec<crate::meta::alerts::notification_kind::NotificationKind>,
}

impl Template {
    /// Empty `applies_to` applies to every kind.
    pub fn applies_to_kind(
        &self,
        kind: crate::meta::alerts::notification_kind::NotificationKind,
    ) -> bool {
        self.applies_to.is_empty() || self.applies_to.contains(&kind)
    }
}

impl MemorySize for Template {
    fn mem_size(&self) -> usize {
        std::mem::size_of::<Template>()
            + self.id.mem_size()
            + self.org_id.mem_size()
            + self.name.mem_size()
            + self.body.mem_size()
            + self.applies_to.len()
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum TemplateType {
    #[default]
    Http,
    Email {
        title: String,
    },
    Sns,
}

impl fmt::Display for TemplateType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TemplateType::Http => write!(f, "http"),
            TemplateType::Email { .. } => write!(f, "email"),
            TemplateType::Sns => write!(f, "sns"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum TemplateKind {
    #[default]
    Custom,
    Content,
}

impl TemplateKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            TemplateKind::Custom => "custom",
            TemplateKind::Content => "content",
        }
    }
}

impl std::fmt::Display for TemplateKind {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl From<&str> for TemplateKind {
    fn from(s: &str) -> Self {
        match s {
            "content" => TemplateKind::Content,
            _ => TemplateKind::Custom,
        }
    }
}

impl Destination {
    /// Get prebuilt destination configurations for common services
    ///
    /// This provides predefined configurations for popular notification services
    /// that users can customize with their own URLs and credentials.
    pub fn prebuilt_destinations() -> Vec<Self> {
        // Load from config file instead of embedded code
        crate::prebuilt_loader::load_prebuilt_destinations()
    }
}

#[cfg(test)]
mod tests {
    use svix_ksuid::KsuidLike;

    use super::*;

    #[test]
    fn test_template_kind_serde_roundtrip_and_default() {
        // Old-shape JSON (no kind) must deserialize to Custom — mixed-version rule.
        let old: Template =
            serde_json::from_str(r#"{"org_id":"o","name":"t","body":"b","type":"http"}"#).unwrap();
        assert_eq!(old.kind, TemplateKind::Custom);

        let content: Template = serde_json::from_str(
            r#"{"org_id":"o","name":"t","body":"{}","type":"http","kind":"content"}"#,
        )
        .unwrap();
        assert_eq!(content.kind, TemplateKind::Content);

        let back = serde_json::to_string(&content).unwrap();
        assert!(back.contains(r#""kind":"content""#));
    }

    #[test]
    fn test_destination_is_alert_destinations() {
        let alert_dest = Destination {
            id: None,
            org_id: "test_org".to_string(),
            name: "alert_dest".to_string(),
            module: Module::Alert {
                template: Some("template".to_string()),
                destination_type: DestinationType::Http(Endpoint::default()),
            },
        };
        assert!(alert_dest.is_alert_destinations());

        let pipeline_dest = Destination {
            id: None,
            org_id: "test_org".to_string(),
            name: "pipeline_dest".to_string(),
            module: Module::Pipeline {
                endpoint: Endpoint::default(),
            },
        };
        assert!(!pipeline_dest.is_alert_destinations());
    }

    #[test]
    fn test_module_default() {
        let module = Module::default();
        match module {
            Module::Alert {
                template,
                destination_type,
            } => {
                assert_eq!(template, None);
                assert!(matches!(destination_type, DestinationType::Http(_)));
            }
            _ => panic!("Default should be Alert"),
        }
    }

    #[test]
    fn test_module_display() {
        let alert_module = Module::Alert {
            template: Some("test".to_string()),
            destination_type: DestinationType::Http(Endpoint::default()),
        };
        assert_eq!(alert_module.to_string(), "alert");

        let pipeline_module = Module::Pipeline {
            endpoint: Endpoint::default(),
        };
        assert_eq!(pipeline_module.to_string(), "pipeline");
    }

    #[test]
    fn test_destination_type_default() {
        let dest_type = DestinationType::default();
        assert!(matches!(dest_type, DestinationType::Http(_)));
    }

    #[test]
    fn test_endpoint_with_headers() {
        let mut headers = HashMap::new();
        headers.insert("Authorization".to_string(), "Bearer token".to_string());
        headers.insert("Content-Type".to_string(), "application/json".to_string());

        let endpoint = Endpoint {
            url: "https://api.example.com".to_string(),
            method: HTTPType::POST,
            skip_tls_verify: false,
            headers: Some(headers.clone()),
            output_format: Some(HTTPOutputFormat::JSON),
            destination_type: Some("custom".to_string()),
            metadata: HashMap::new(),
        };

        assert_eq!(endpoint.url, "https://api.example.com");
        assert_eq!(endpoint.method, HTTPType::POST);
        assert!(!endpoint.skip_tls_verify);
        assert_eq!(endpoint.headers, Some(headers));
        assert_eq!(endpoint.output_format, Some(HTTPOutputFormat::JSON));
        assert_eq!(endpoint.destination_type, Some("custom".to_string()));
    }

    #[test]
    fn test_template_with_id() {
        let id = svix_ksuid::Ksuid::new(None, None);
        let template = Template {
            id: Some(id),
            org_id: "test_org".to_string(),
            name: "test_template".to_string(),
            is_default: true,
            template_type: TemplateType::Email {
                title: "Test Email".to_string(),
            },
            body: "Hello {{name}}!".to_string(),
            kind: TemplateKind::default(),
            applies_to: Vec::new(),
        };

        assert_eq!(template.id, Some(id));
        assert_eq!(template.org_id, "test_org");
        assert_eq!(template.name, "test_template");
        assert!(template.is_default);
        assert!(matches!(template.template_type, TemplateType::Email { .. }));
        assert_eq!(template.body, "Hello {{name}}!");
    }

    #[test]
    fn test_template_type_display() {
        assert_eq!(TemplateType::Http.to_string(), "http");
        assert_eq!(
            TemplateType::Email {
                title: "Test".to_string()
            }
            .to_string(),
            "email"
        );
        assert_eq!(TemplateType::Sns.to_string(), "sns");
    }

    #[test]
    fn test_serialization_deserialization() {
        let destination = Destination {
            id: Some(svix_ksuid::Ksuid::new(None, None)),
            org_id: "test_org".to_string(),
            name: "test_dest".to_string(),
            module: Module::Alert {
                template: Some("alert_template".to_string()),
                destination_type: DestinationType::Email(Email {
                    recipients: vec!["user@example.com".to_string()],
                }),
            },
        };

        let serialized = serde_json::to_string(&destination).unwrap();
        let deserialized: Destination = serde_json::from_str(&serialized).unwrap();

        assert_eq!(destination.org_id, deserialized.org_id);
        assert_eq!(destination.name, deserialized.name);
        assert!(matches!(deserialized.module, Module::Alert { .. }));
    }

    #[test]
    fn test_destination_type_http() {
        let endpoint = Endpoint {
            url: "https://webhook.example.com".to_string(),
            method: HTTPType::POST,
            skip_tls_verify: true,
            headers: None,
            output_format: None,
            destination_type: Some("openobserve".to_string()),
            metadata: HashMap::new(),
        };

        let dest_type = DestinationType::Http(endpoint.clone());
        assert!(matches!(dest_type, DestinationType::Http(_)));
    }

    #[test]
    fn test_destination_type_email() {
        let email = Email {
            recipients: vec![
                "admin@example.com".to_string(),
                "user@example.com".to_string(),
            ],
        };

        let dest_type = DestinationType::Email(email.clone());
        assert!(matches!(dest_type, DestinationType::Email(_)));
    }

    #[test]
    fn test_destination_type_sns() {
        let sns = AwsSns {
            sns_topic_arn: "arn:aws:sns:us-east-1:123456789012:my-topic".to_string(),
            aws_region: "us-east-1".to_string(),
        };

        let dest_type = DestinationType::Sns(sns.clone());
        assert!(matches!(dest_type, DestinationType::Sns(_)));
    }

    #[test]
    fn test_module_alert() {
        let module = Module::Alert {
            template: Some("alert_template".to_string()),
            destination_type: DestinationType::Http(Endpoint::default()),
        };

        match module {
            Module::Alert {
                template,
                destination_type,
            } => {
                assert_eq!(template, Some("alert_template".to_string()));
                assert!(matches!(destination_type, DestinationType::Http(_)));
            }
            _ => panic!("Should be Alert module"),
        }
    }

    #[test]
    fn test_module_pipeline() {
        let endpoint = Endpoint {
            url: "https://pipeline.example.com".to_string(),
            method: HTTPType::PUT,
            skip_tls_verify: false,
            headers: None,
            output_format: None,
            destination_type: Some("splunk".to_string()),
            metadata: HashMap::new(),
        };

        let module = Module::Pipeline {
            endpoint: endpoint.clone(),
        };

        match module {
            Module::Pipeline {
                endpoint: pipeline_endpoint,
            } => {
                assert_eq!(pipeline_endpoint.url, "https://pipeline.example.com");
                assert_eq!(pipeline_endpoint.method, HTTPType::PUT);
                assert_eq!(
                    pipeline_endpoint.destination_type,
                    Some("splunk".to_string())
                );
            }
            _ => panic!("Should be Pipeline module"),
        }
    }

    #[test]
    fn test_template_type_email_with_title() {
        let template_type = TemplateType::Email {
            title: "Welcome Email".to_string(),
        };

        match template_type {
            TemplateType::Email { title } => {
                assert_eq!(title, "Welcome Email");
            }
            _ => panic!("Should be Email template type"),
        }
    }

    #[test]
    fn test_prebuilt_destinations() {
        let prebuilt = Destination::prebuilt_destinations();

        // Slack, Teams, PagerDuty, Discord, Generic Webhook, Opsgenie, ServiceNow, Jira and Email.
        assert_eq!(prebuilt.len(), 9);

        // Check that each destination has expected properties
        // Use flexible matching since names may vary between JSON config and built-in defaults
        let slack = prebuilt.iter().find(|d| d.name.contains("Slack")).unwrap();
        assert_eq!(slack.org_id, "");
        match &slack.module {
            Module::Alert {
                destination_type, ..
            } => match destination_type {
                DestinationType::Http(endpoint) => {
                    assert!(endpoint.url.contains("slack.com"));
                    assert_eq!(endpoint.method, HTTPType::POST);
                    assert_eq!(endpoint.destination_type.as_ref().unwrap(), "slack");
                }
                _ => panic!("Slack destination should be HTTP type"),
            },
            _ => panic!("Should be Alert module"),
        }

        // Check Teams destination
        let teams = prebuilt.iter().find(|d| d.name.contains("Teams")).unwrap();
        match &teams.module {
            Module::Alert {
                destination_type, ..
            } => match destination_type {
                DestinationType::Http(endpoint) => {
                    assert!(endpoint.url.contains("webhook.office.com"));
                    assert_eq!(endpoint.destination_type.as_ref().unwrap(), "teams");
                }
                _ => panic!("Teams destination should be HTTP type"),
            },
            _ => panic!("Should be Alert module"),
        }

        // Check Email destination
        let email = prebuilt.iter().find(|d| d.name.contains("Email")).unwrap();
        match &email.module {
            Module::Alert {
                destination_type, ..
            } => match destination_type {
                DestinationType::Email(email_config) => {
                    assert!(!email_config.recipients.is_empty());
                    assert!(email_config.recipients[0].contains("@"));
                }
                _ => panic!("Email destination should be Email type"),
            },
            _ => panic!("Should be Alert module"),
        }
    }

    #[test]
    fn test_http_type_display() {
        assert_eq!(HTTPType::POST.to_string(), "post");
        assert_eq!(HTTPType::PUT.to_string(), "put");
        assert_eq!(HTTPType::GET.to_string(), "get");
    }

    #[test]
    fn test_http_output_format_content_type() {
        assert_eq!(
            HTTPOutputFormat::JSON.get_content_type(),
            "application/json"
        );
        assert_eq!(
            HTTPOutputFormat::NDJSON.get_content_type(),
            "application/x-ndjson"
        );
        assert_eq!(
            HTTPOutputFormat::NestedEvent.get_content_type(),
            "application/x-ndjson"
        );
        assert_eq!(
            HTTPOutputFormat::ESBulk {
                index: "test".to_string()
            }
            .get_content_type(),
            "application/x-ndjson"
        );
        assert_eq!(
            HTTPOutputFormat::StringSeparated {
                separator: ",".to_string()
            }
            .get_content_type(),
            "text/plain"
        );
    }

    // serde_json::Value doesn't implement AsRef<Value>, so we use a newtype wrapper
    #[derive(serde::Serialize)]
    struct JsonRow(serde_json::Value);

    impl AsRef<serde_json::Value> for JsonRow {
        fn as_ref(&self) -> &serde_json::Value {
            &self.0
        }
    }

    #[test]
    fn remote_body_wire_bytes() {
        use std::sync::Arc;

        use HTTPOutputFormat::*;
        let data = [
            Arc::new(serde_json::json!({"a":1,"tag":false,"nested":{"tag":2}})),
            Arc::new(Value::Null),
            Arc::new(serde_json::from_str("123456789012345678901234567890").unwrap()),
        ];
        let metadata = HashMap::from([
            ("tag".to_string(), "λ\n".to_string()),
            ("new".to_string(), "quoted\"".to_string()),
        ]);
        let first = r#"{"a":1,"tag":"λ\n","nested":{"tag":2},"new":"quoted\""}"#;
        let last = "123456789012345678901234567890";
        let action = r#"{"index":{"_index":"a\"b"}}"#;
        for (format, expected, empty) in [
            (JSON, format!("[{first},null,{last}]"), "[]"),
            (NDJSON, format!("{first}\nnull\n{last}"), ""),
            (
                NestedEvent,
                format!("{{\"event\":{first}}}\n{{\"event\":null}}\n{{\"event\":{last}}}"),
                "",
            ),
            (
                ESBulk {
                    index: "a\"b".into(),
                },
                format!("{action}\n{first}\n{action}\nnull\n{action}\n{last}\n"),
                "\n",
            ),
            (
                StringSeparated {
                    separator: "|\n".into(),
                },
                format!("{first}|\nnull|\n{last}"),
                "",
            ),
        ] {
            assert_eq!(
                format.get_body_from_data(&data, &metadata),
                expected.as_bytes()
            );
            assert_eq!(
                format.get_body_from_data(&data[..0], &metadata),
                empty.as_bytes()
            );
        }
        assert_eq!(data[0]["tag"], false);
    }

    #[test]
    fn test_http_output_format_get_body_json() {
        let fmt = HTTPOutputFormat::JSON;
        let data = vec![JsonRow(
            serde_json::json!({"level": "info", "msg": "hello"}),
        )];
        let meta = HashMap::new();
        let body = fmt.get_body_from_data(&data, &meta);
        let parsed: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0]["level"], "info");
    }

    #[test]
    fn test_http_output_format_get_body_ndjson() {
        let fmt = HTTPOutputFormat::NDJSON;
        let data = vec![
            JsonRow(serde_json::json!({"a": 1})),
            JsonRow(serde_json::json!({"b": 2})),
        ];
        let meta = HashMap::new();
        let body = fmt.get_body_from_data(&data, &meta);
        let text = String::from_utf8(body).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].contains("\"a\""));
        assert!(lines[1].contains("\"b\""));
    }

    #[test]
    fn test_http_output_format_get_body_es_bulk() {
        let fmt = HTTPOutputFormat::ESBulk {
            index: "my-index".to_string(),
        };
        let data = vec![JsonRow(serde_json::json!({"field": "value"}))];
        let meta = HashMap::new();
        let body = fmt.get_body_from_data(&data, &meta);
        let text = String::from_utf8(body).unwrap();
        // ES Bulk payload must end with newline
        assert!(text.ends_with('\n'));
        let lines: Vec<&str> = text.lines().collect();
        // 2 lines per record: action + document
        assert_eq!(lines.len(), 2);
        let action: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(action["index"]["_index"], "my-index");
    }

    #[test]
    fn test_http_output_format_get_body_metadata_injected() {
        let fmt = HTTPOutputFormat::JSON;
        let data = vec![JsonRow(serde_json::json!({"key": "val"}))];
        let mut meta = HashMap::new();
        meta.insert("org_id".to_string(), "myorg".to_string());
        let body = fmt.get_body_from_data(&data, &meta);
        let parsed: Vec<serde_json::Value> = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed[0]["org_id"], "myorg");
        assert_eq!(parsed[0]["key"], "val");
    }

    #[test]
    fn test_http_output_format_get_body_nested_event() {
        let fmt = HTTPOutputFormat::NestedEvent;
        let data = vec![
            JsonRow(serde_json::json!({"level": "warn"})),
            JsonRow(serde_json::json!({"level": "error"})),
        ];
        let meta = HashMap::new();
        let body = fmt.get_body_from_data(&data, &meta);
        let text = String::from_utf8(body).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: serde_json::Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(first["event"]["level"], "warn");
        let second: serde_json::Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(second["event"]["level"], "error");
    }

    #[test]
    fn test_http_output_format_get_body_string_separated() {
        let fmt = HTTPOutputFormat::StringSeparated {
            separator: "|".to_string(),
        };
        let data = vec![
            JsonRow(serde_json::json!({"x": 1})),
            JsonRow(serde_json::json!({"x": 2})),
        ];
        let meta = HashMap::new();
        let body = fmt.get_body_from_data(&data, &meta);
        let text = String::from_utf8(body).unwrap();
        assert!(text.contains('|'));
        let parts: Vec<&str> = text.split('|').collect();
        assert_eq!(parts.len(), 2);
        let p0: serde_json::Value = serde_json::from_str(parts[0]).unwrap();
        assert_eq!(p0["x"], 1);
    }

    #[test]
    fn test_endpoint_none_optional_fields_absent_from_json() {
        let ep = Endpoint {
            url: "http://example.com".to_string(),
            method: HTTPType::POST,
            skip_tls_verify: false,
            headers: None,
            output_format: None,
            destination_type: None,
            metadata: HashMap::new(),
        };
        let json = serde_json::to_value(&ep).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("headers"));
        assert!(!obj.contains_key("output_format"));
        assert!(!obj.contains_key("destination_type"));
    }

    #[test]
    fn test_endpoint_some_optional_fields_present_in_json() {
        let mut headers = HashMap::new();
        headers.insert("X-Token".to_string(), "abc".to_string());
        let ep = Endpoint {
            url: "http://example.com".to_string(),
            method: HTTPType::GET,
            skip_tls_verify: false,
            headers: Some(headers),
            output_format: Some(HTTPOutputFormat::JSON),
            destination_type: Some("custom".to_string()),
            metadata: HashMap::new(),
        };
        let json = serde_json::to_value(&ep).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("headers"));
        assert!(obj.contains_key("output_format"));
        assert!(obj.contains_key("destination_type"));
    }

    #[test]
    fn test_module_alert_template_none_absent_from_json() {
        let module = Module::Alert {
            template: None,
            destination_type: DestinationType::Http(Endpoint::default()),
        };
        let json = serde_json::to_value(&module).unwrap();
        // Module is externally tagged: {"alert": {...inner...}}
        let inner = json.get("alert").unwrap();
        let obj = inner.as_object().unwrap();
        assert!(!obj.contains_key("template"));
    }

    #[test]
    fn test_module_alert_template_some_present_in_json() {
        let module = Module::Alert {
            template: Some("my_template".to_string()),
            destination_type: DestinationType::Http(Endpoint::default()),
        };
        let json = serde_json::to_value(&module).unwrap();
        // Module is externally tagged: {"alert": {...inner...}}
        let inner = json.get("alert").unwrap();
        let obj = inner.as_object().unwrap();
        assert!(obj.contains_key("template"));
        assert_eq!(obj["template"], serde_json::json!("my_template"));
    }

    #[test]
    fn slack_app_target_defaults_fill_an_older_body_and_ignore_a_newer_field() {
        let old: SlackAppTarget = serde_json::from_value(serde_json::json!({
            "installation_id": "i1", "channel_id": "C1", "channel_name": "ops",
        }))
        .unwrap();
        assert!(old.buttons);
        assert_eq!(old.refire_reuse_minutes, 30);
        assert_eq!(old.mention, MentionRule::Default);
        assert_eq!(old.auto_investigate, AutoInvestigate::Off);
        assert!(!old.shared_channel_confirmed && !old.oncall_room_confirmed);
        assert!(old.previous_webhook.is_none());
        let newer: SlackAppTarget = serde_json::from_value(serde_json::json!({
            "installation_id": "i1", "channel_id": "C1", "channel_name": "ops",
            "thread_mode": "always",
        }))
        .unwrap();
        assert_eq!(newer, old);
        let json = serde_json::to_value(&old).unwrap();
        assert!(json.get("previous_webhook").is_none());
        assert_eq!(json["mention"], "default");
        assert_eq!(json["auto_investigate"], "off");
    }

    #[test]
    fn mention_rules_are_a_word_or_a_subteam_object() {
        for (rule, text) in [
            (MentionRule::Here, "\"here\""),
            (MentionRule::Channel, "\"channel\""),
            (MentionRule::None, "\"none\""),
        ] {
            assert_eq!(serde_json::to_string(&rule).unwrap(), text);
            assert_eq!(serde_json::from_str::<MentionRule>(text).unwrap(), rule);
        }
        let subteam = MentionRule::Subteam {
            subteam_id: "S1".into(),
            handle: "sre".into(),
        };
        let json = serde_json::json!({"subteam_id": "S1", "handle": "sre"});
        assert_eq!(serde_json::to_value(&subteam).unwrap(), json);
        assert_eq!(
            serde_json::from_value::<MentionRule>(json).unwrap(),
            subteam
        );
        let switched = SlackAppTarget {
            previous_webhook: Some(Endpoint {
                url: "https://hooks.slack.com/services/x".into(),
                ..Default::default()
            }),
            ..Default::default()
        };
        let back: SlackAppTarget =
            serde_json::from_value(serde_json::to_value(&switched).unwrap()).unwrap();
        assert_eq!(back, switched);
    }

    #[test]
    fn a_slack_app_row_is_flat_under_its_tag_and_only_it_is_unreadable_to_an_older_node() {
        #[derive(Deserialize)]
        #[serde(tag = "type", rename_all = "snake_case")]
        #[allow(dead_code)]
        enum PreviousRelease {
            Http(Endpoint),
            Email(Email),
            Sns(AwsSns),
        }
        let app = DestinationType::SlackApp(SlackAppTarget {
            installation_id: "I0FAKE00001".into(),
            channel_id: "C0FAKE00001".into(),
            channel_name: "sre-prod".into(),
            ..Default::default()
        });
        let json = serde_json::to_value(&app).unwrap();
        assert_eq!(json["type"], "slack_app");
        assert_eq!(json["channel_id"], "C0FAKE00001");
        assert_eq!(json["buttons"], true);
        let DestinationType::SlackApp(back) = serde_json::from_value(json.clone()).unwrap() else {
            panic!("a slack_app row decodes as SlackApp");
        };
        assert_eq!(back.channel_name, "sre-prod");
        let err = serde_json::from_value::<PreviousRelease>(json)
            .err()
            .expect(
                "an older node cannot decode it, which is why R-128 and the version guard exist",
            );
        assert!(err.to_string().contains("slack_app"), "{err}");
        let http = serde_json::to_value(DestinationType::Http(Endpoint::default())).unwrap();
        assert!(serde_json::from_value::<PreviousRelease>(http).is_ok());
    }

    #[test]
    fn jira_and_incident_platforms_derive_their_request_urls() {
        let typed = |t: Option<&str>, format: Option<&str>| Endpoint {
            destination_type: t.map(String::from),
            metadata: format
                .map(|f| ("render_format".to_string(), f.to_string()))
                .into_iter()
                .collect(),
            ..Default::default()
        };
        for t in ["jira", "pagerduty", "opsgenie", "servicenow"] {
            assert!(typed(Some(t), None).derives_request_urls(), "{t}");
        }
        for f in ["pagerduty", "opsgenie", "servicenow"] {
            assert!(typed(Some("custom"), Some(f)).derives_request_urls(), "{f}");
        }
        for t in ["slack", "discord", "teams", "custom"] {
            assert!(!typed(Some(t), None).derives_request_urls(), "{t}");
        }
        assert!(!typed(None, Some("slack")).derives_request_urls());
        assert!(!typed(None, None).derives_request_urls());
    }

    #[test]
    fn endpoint_is_jira_reads_its_destination_type() {
        let typed = |t: Option<&str>| Endpoint {
            destination_type: t.map(String::from),
            ..Default::default()
        };
        assert!(typed(Some(JIRA_DESTINATION_TYPE)).is_jira());
        assert!(!typed(Some("custom")).is_jira());
        assert!(
            !typed(Some("Jira")).is_jira(),
            "the saved type is matched exactly"
        );
        assert!(!typed(None).is_jira());
    }

    #[test]
    fn a_revision_follows_the_content_not_the_map_order() {
        let hook = |headers: &[(&str, &str)]| Destination {
            org_id: "o".into(),
            name: "hook".into(),
            module: Module::Alert {
                template: None,
                destination_type: DestinationType::Http(Endpoint {
                    url: "https://hooks.example.com/a".into(),
                    headers: Some(
                        headers
                            .iter()
                            .map(|(k, v)| (k.to_string(), v.to_string()))
                            .collect(),
                    ),
                    ..Default::default()
                }),
            },
            ..Default::default()
        };
        let pairs: Vec<(String, String)> = (0..32)
            .map(|n| (format!("X-H{n}"), format!("v{n}")))
            .collect();
        let forward: Vec<(&str, &str)> = pairs
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        let backward: Vec<(&str, &str)> = forward.iter().rev().copied().collect();
        assert_eq!(hook(&forward).revision(), hook(&backward).revision());
        let mut changed = forward.clone();
        changed[0].1 = "other";
        assert_ne!(hook(&forward).revision(), hook(&changed).revision());
        assert_eq!(hook(&forward).revision().len(), 32);
    }
}
