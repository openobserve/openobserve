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

//! Generic adapter for regex pattern formats
//!
//! Supports flexible JSON formats including pyWhat, custom patterns, and minimal formats.
//! Only requires 'name' and 'pattern' (or 'regex') fields, all others are optional.

use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::github::types::GitHubError;

/// The pattern library as of [`SEED_REGEX_PATTERNS_DATE`], compiled in for jobs and offline
/// installs. Same file as the default `ZO_REGEX_PATTERNS_SOURCE_URL` (`regex.json`), minus the
/// `Examples` samples: they are secret-shaped, so GitHub push protection rejects them.
pub const SEED_REGEX_PATTERNS_JSON: &str = include_str!("regex_patterns_seed.json");

/// Date (UTC) of the openobserve/sdr_patterns commit that [`SEED_REGEX_PATTERNS_JSON`] copies.
pub const SEED_REGEX_PATTERNS_DATE: &str = "2026-12-08";

static EMBEDDED_PATTERNS: LazyLock<Vec<BuiltInPatternResponse>> = LazyLock::new(|| {
    PyWhatAdapter::parse_patterns(SEED_REGEX_PATTERNS_JSON.as_bytes())
        .expect("the compiled-in regex pattern seed is valid JSON")
});

/// Generic pattern format - supports multiple field name variations
/// This makes the system flexible to work with different JSON sources
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GenericPattern {
    // Name field - case insensitive via serde flatten
    #[serde(alias = "name", alias = "title", alias = "Title")]
    #[serde(rename = "Name")]
    pub name: String,

    // Pattern/Regex field - PyWhat uses "Regex", others might use "pattern"
    #[serde(alias = "regex", alias = "pattern", alias = "Pattern")]
    #[serde(rename = "Regex")]
    pub regex: String,

    // Optional fields
    #[serde(alias = "description", alias = "desc")]
    #[serde(rename = "Description")]
    #[serde(default)]
    pub description: Option<String>,

    #[serde(alias = "rarity", alias = "priority")]
    #[serde(rename = "Rarity")]
    #[serde(default = "default_rarity")]
    pub rarity: f64,

    #[serde(alias = "url", alias = "link")]
    #[serde(rename = "URL")]
    #[serde(default)]
    pub url: Option<String>,

    #[serde(alias = "tags", alias = "categories", alias = "category")]
    #[serde(rename = "Tags")]
    #[serde(default)]
    pub tags: Vec<String>,

    #[serde(alias = "examples")]
    #[serde(rename = "Examples")]
    #[serde(default)]
    pub examples: Option<PatternExamples>,

    #[serde(default)]
    pub plural_name: bool,
}

fn default_rarity() -> f64 {
    0.5
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PatternExamples {
    #[serde(alias = "valid")]
    #[serde(rename = "Valid")]
    #[serde(default)]
    pub valid: Vec<String>,

    #[serde(alias = "invalid")]
    #[serde(rename = "Invalid")]
    #[serde(default)]
    pub invalid: Vec<String>,
}

/// OpenObserve built-in pattern format (for API response)
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BuiltInPatternResponse {
    pub name: String,
    pub pattern: String,
    pub description: String,
    pub tags: Vec<String>,
    pub rarity: f64,
    pub url: Option<String>,
    pub examples: PatternExamples,
}

impl From<GenericPattern> for BuiltInPatternResponse {
    fn from(p: GenericPattern) -> Self {
        Self {
            name: p.name,
            pattern: p.regex,
            description: p.description.unwrap_or_default(),
            tags: p.tags,
            rarity: p.rarity,
            url: p.url,
            examples: p.examples.unwrap_or(PatternExamples {
                valid: vec![],
                invalid: vec![],
            }),
        }
    }
}

/// Adapter for regex patterns - supports multiple formats (PyWhat, custom, minimal)
pub struct PyWhatAdapter;

impl PyWhatAdapter {
    /// Fetch and transform patterns; within the TTL they come from `github_service`'s cache.
    pub async fn fetch_built_in_patterns(
        github_service: &crate::github::GitHubDataService,
        url: &str,
    ) -> Result<Vec<BuiltInPatternResponse>, GitHubError> {
        log::info!("Fetching regex patterns from: {}", url);

        let data = github_service.fetch_with_cache(url, false).await?;
        let patterns = Self::parse_patterns(&data)?;
        log::info!("Successfully fetched {} patterns", patterns.len());
        Ok(patterns)
    }

    /// The compiled-in library; needs no network, so a background job can call it.
    pub fn embedded_built_in_patterns() -> &'static [BuiltInPatternResponse] {
        &EMBEDDED_PATTERNS
    }

    pub fn parse_patterns(data: &[u8]) -> Result<Vec<BuiltInPatternResponse>, GitHubError> {
        let patterns: Vec<GenericPattern> =
            serde_json::from_slice(data).map_err(|e| GitHubError::ParseError(e.to_string()))?;
        Ok(patterns.into_iter().map(|p| p.into()).collect())
    }

    /// Filter patterns by search query
    pub fn filter_by_search(
        patterns: Vec<BuiltInPatternResponse>,
        query: &str,
    ) -> Vec<BuiltInPatternResponse> {
        if query.is_empty() {
            return patterns;
        }

        let query_lower = query.to_lowercase();
        patterns
            .into_iter()
            .filter(|p| {
                p.name.to_lowercase().contains(&query_lower)
                    || p.description.to_lowercase().contains(&query_lower)
                    || p.tags
                        .iter()
                        .any(|t| t.to_lowercase().contains(&query_lower))
            })
            .collect()
    }

    /// Filter patterns by tags
    pub fn filter_by_tags(
        patterns: Vec<BuiltInPatternResponse>,
        tags: &[String],
    ) -> Vec<BuiltInPatternResponse> {
        if tags.is_empty() {
            return patterns;
        }

        let tags_lower: Vec<String> = tags.iter().map(|t| t.to_lowercase()).collect();
        patterns
            .into_iter()
            .filter(|p| {
                p.tags
                    .iter()
                    .any(|pt| tags_lower.contains(&pt.to_lowercase()))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;

    fn create_test_pattern(name: &str, tags: Vec<&str>) -> BuiltInPatternResponse {
        BuiltInPatternResponse {
            name: name.to_string(),
            pattern: "test".to_string(),
            description: "test description".to_string(),
            tags: tags.iter().map(|s| s.to_string()).collect(),
            rarity: 1.0,
            url: None,
            examples: PatternExamples {
                valid: vec![],
                invalid: vec![],
            },
        }
    }

    #[test]
    fn test_filter_by_search() {
        let patterns = vec![
            create_test_pattern("SSH Key", vec!["Credentials"]),
            create_test_pattern("Email", vec!["PII"]),
            create_test_pattern("IP Address", vec!["Network"]),
        ];

        let filtered = PyWhatAdapter::filter_by_search(patterns.clone(), "ssh");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].name, "SSH Key");

        let filtered = PyWhatAdapter::filter_by_search(patterns.clone(), "");
        assert_eq!(filtered.len(), 3);
    }

    #[test]
    fn test_filter_by_tags() {
        let patterns = vec![
            create_test_pattern("SSH Key", vec!["Credentials", "SSH"]),
            create_test_pattern("Email", vec!["PII"]),
            create_test_pattern("Password", vec!["Credentials"]),
        ];

        let filtered =
            PyWhatAdapter::filter_by_tags(patterns.clone(), &["Credentials".to_string()]);
        assert_eq!(filtered.len(), 2);

        let filtered = PyWhatAdapter::filter_by_tags(patterns.clone(), &[]);
        assert_eq!(filtered.len(), 3);
    }

    /// Serves `body` on a local port and counts the requests it answers.
    async fn serve_counting_requests(body: &'static str) -> (String, Arc<AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/regex.json", listener.local_addr().unwrap());
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = Vec::new();
                let mut buf = [0u8; 1024];
                while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                    match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => request.extend_from_slice(&buf[..n]),
                    }
                }
                counter.fetch_add(1, Ordering::SeqCst);
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        (url, hits)
    }

    #[tokio::test]
    async fn test_fetch_built_in_patterns_reuses_cache_within_ttl() {
        let (url, hits) =
            serve_counting_requests(r#"[{"Name": "Email", "Regex": "^test$"}]"#).await;
        let service = crate::github::GitHubDataService::new();

        let first = PyWhatAdapter::fetch_built_in_patterns(&service, &url)
            .await
            .unwrap();
        let second = PyWhatAdapter::fetch_built_in_patterns(&service, &url)
            .await
            .unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert_eq!(first.len(), 1);
        assert_eq!(second[0].name, first[0].name);

        service.fetch_with_cache(&url, true).await.unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn test_default_rarity_is_half() {
        assert!((default_rarity() - 0.5).abs() < 1e-10);
    }

    #[test]
    fn test_from_generic_pattern_maps_fields() {
        let gp = GenericPattern {
            name: "Test Pattern".to_string(),
            regex: "^test$".to_string(),
            description: Some("A test pattern".to_string()),
            rarity: 0.8,
            url: Some("https://example.com".to_string()),
            tags: vec!["test".to_string()],
            examples: None,
            plural_name: false,
        };
        let response = BuiltInPatternResponse::from(gp);
        assert_eq!(response.name, "Test Pattern");
        assert_eq!(response.pattern, "^test$");
        assert_eq!(response.description, "A test pattern");
        assert_eq!(response.rarity, 0.8);
        assert!(response.examples.valid.is_empty());
    }

    #[test]
    fn test_from_generic_pattern_uses_default_examples_when_none() {
        let gp = GenericPattern {
            name: "P".to_string(),
            regex: ".*".to_string(),
            description: None,
            rarity: 0.5,
            url: None,
            tags: vec![],
            examples: None,
            plural_name: false,
        };
        let response = BuiltInPatternResponse::from(gp);
        assert!(response.description.is_empty());
        assert!(response.examples.valid.is_empty());
        assert!(response.examples.invalid.is_empty());
    }

    #[test]
    fn test_embedded_patterns_parse_without_network() {
        let patterns = PyWhatAdapter::embedded_built_in_patterns();
        assert_eq!(patterns.len(), 95);
        assert!(
            patterns
                .iter()
                .all(|p| !p.name.is_empty() && !p.pattern.is_empty())
        );
        assert!(patterns.iter().any(|p| p.name == "Email Address"));
    }

    #[test]
    fn test_embedded_patterns_have_no_lookaround_or_backreference() {
        // vectorscan cannot compile these constructs, so such a pattern would never match
        for p in PyWhatAdapter::embedded_built_in_patterns() {
            let unsupported = ["(?=", "(?!", "(?<=", "(?<!", "(?("]
                .iter()
                .any(|t| p.pattern.contains(t))
                || p.pattern
                    .as_bytes()
                    .windows(2)
                    .any(|w| w[0] == b'\\' && w[1].is_ascii_digit() && w[1] != b'0');
            assert!(
                !unsupported,
                "{} uses lookaround or a back-reference",
                p.name
            );
        }
    }

    #[test]
    fn test_parse_patterns_rejects_invalid_json() {
        assert!(matches!(
            PyWhatAdapter::parse_patterns(b"not json"),
            Err(GitHubError::ParseError(_))
        ));
    }
}
