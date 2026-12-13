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

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

use ::datafusion::logical_expr::ScalarUDF;
use arrow_schema::Schema;
use config::meta::stream::StreamType;
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::re_patterns::{PatternManager, search_redact::SearchProtection};

use crate::datafusion::physical_optimizer::sdr_redact::redacted_columns;
#[cfg(feature = "enterprise")]
use crate::datafusion::physical_optimizer::sdr_redact::state_mismatch_reason;

/// What the scanning node redacts for the one stream it reads.
#[derive(Debug, Default)]
pub(super) struct ScanRedaction {
    protected: bool,
    udfs: HashMap<String, Arc<ScalarUDF>>,
}

impl ScanRedaction {
    /// Fails closed: a protected stream whose patterns cannot be applied, or whose state differs
    /// from the leader's `expected` digest, is not scanned. A `raw` stream scans as unprotected.
    #[cfg(feature = "enterprise")]
    pub(super) async fn load(
        trace_id: &str,
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        schema: &Schema,
        raw: bool,
        expected: Option<&str>,
    ) -> Result<Self, Error> {
        use arrow_schema::DataType;
        use o2_enterprise::enterprise::re_patterns::{
            get_pattern_manager, search_redact_udf::sdr_redact_udf,
        };

        if raw {
            return Ok(Self::default());
        }
        let manager = get_pattern_manager().await.map_err(|e| {
            Error::ResourceError(format!("search-time redaction is unavailable: {e}"))
        })?;
        let stream = ScanStream {
            trace_id,
            org_id,
            stream_type,
            stream_name,
        };
        let resync = || manager.reload_stream(org_id, stream_type, stream_name);
        let Some(protection) = verified_protection(manager, &stream, expected, resync).await?
        else {
            return Ok(Self::default());
        };
        // A field the schema types as non-string carries no text a pattern could match.
        let udfs = protection
            .fields
            .iter()
            .filter(|field| {
                schema.field_with_name(field).is_ok_and(|f| {
                    matches!(
                        f.data_type(),
                        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View
                    )
                })
            })
            .map(|field| {
                let udf = sdr_redact_udf(org_id, stream_type, stream_name, field);
                (field.clone(), udf)
            })
            .collect();
        Ok(Self {
            protected: true,
            udfs,
        })
    }

    #[cfg(not(feature = "enterprise"))]
    pub(super) async fn load(
        _trace_id: &str,
        _org_id: &str,
        _stream_type: StreamType,
        _stream_name: &str,
        _schema: &Schema,
        _raw: bool,
        _expected: Option<&str>,
    ) -> Result<Self, Error> {
        Ok(Self::default())
    }

    pub(super) fn is_protected(&self) -> bool {
        self.protected
    }

    pub(super) fn udfs(&self) -> &HashMap<String, Arc<ScalarUDF>> {
        &self.udfs
    }

    /// The protected fields plus the raw-copy columns; empty for an unprotected stream.
    pub(super) fn redacted_columns(&self) -> HashSet<String> {
        if self.protected {
            redacted_columns(&self.udfs)
        } else {
            Default::default()
        }
    }
}

/// The one stream a scan reads, named in its redaction checks and logs.
#[cfg(feature = "enterprise")]
struct ScanStream<'a> {
    trace_id: &'a str,
    org_id: &'a str,
    stream_type: StreamType,
    stream_name: &'a str,
}

/// The stream's protection once it matches the leader's `expected` digest. On a mismatch this
/// node resyncs the stream once, then refuses with 503 if the two still differ.
#[cfg(feature = "enterprise")]
async fn verified_protection<F, Fut>(
    manager: &PatternManager,
    stream: &ScanStream<'_>,
    expected: Option<&str>,
    resync: F,
) -> Result<Option<SearchProtection>, Error>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<(), anyhow::Error>>,
{
    let ScanStream {
        trace_id,
        org_id,
        stream_type,
        stream_name,
    } = *stream;
    let protection = || {
        manager
            .search_protection(org_id, stream_type, stream_name)
            .map_err(|e| Error::ResourceError(e.to_string()))
    };
    let own = protection()?;
    let Some(expected) = expected else {
        log::debug!(
            "[trace_id {trace_id}] sdr: leader sent no redaction digest for {stream_type}/{stream_name}"
        );
        return Ok(own);
    };
    if digest_of(&own) == expected {
        return Ok(own);
    }
    log::warn!(
        "[trace_id {trace_id}] sdr: redaction digest of {org_id}/{stream_type}/{stream_name} differs from the leader's ({expected} vs local {}), resyncing",
        digest_of(&own)
    );
    if let Err(e) = resync().await {
        log::warn!(
            "[trace_id {trace_id}] sdr: resync of {org_id}/{stream_type}/{stream_name} failed: {e}"
        );
    }
    let own = protection()?;
    let local = digest_of(&own);
    if local == expected {
        log::warn!(
            "[trace_id {trace_id}] sdr: resync of {org_id}/{stream_type}/{stream_name} matched the leader's digest {expected}"
        );
        return Ok(own);
    }
    log::warn!(
        "[trace_id {trace_id}] sdr: redaction digest of {org_id}/{stream_type}/{stream_name} still differs after resync ({expected} vs local {local}), refusing the scan"
    );
    Err(Error::ErrorCode(
        infra::errors::ErrorCodes::ServiceUnavailable(state_mismatch_reason(
            stream_type,
            stream_name,
        )),
    ))
}

/// The digest a leader sends for this protection: empty when the stream is unprotected.
#[cfg(feature = "enterprise")]
fn digest_of(protection: &Option<SearchProtection>) -> &str {
    protection.as_ref().map_or("", |p| p.digest.as_str())
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use arrow_schema::{DataType, Field};
    use config::meta::{search::SDR_STATE_MISMATCH, stream::PatternAssociation};
    use datafusion::common::TableReference;
    use infra::{errors::ErrorCodes, table::re_pattern::PatternEntry};
    use o2_enterprise::enterprise::re_patterns::PATTERN_MANAGER;

    use super::*;
    use crate::datafusion::distributed::remote_scan::node::RemoteScanNodes;

    const ORG: &str = "sdr_scan_raw";

    fn global_manager() -> &'static PatternManager {
        if PATTERN_MANAGER.get().is_none() {
            let _ = PATTERN_MANAGER.set(PatternManager::empty());
        }
        PATTERN_MANAGER.get().unwrap()
    }

    fn protect(mgr: &PatternManager, stream: &str) {
        mgr.insert_pattern(PatternEntry {
            id: "scan_raw_secret".to_string(),
            org: ORG.to_string(),
            name: "scan_raw_secret".to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: r"SECRETVAL\d+".to_string(),
        });
        mgr.update_associations(
            ORG,
            StreamType::Logs,
            stream,
            vec![],
            vec![PatternAssociation {
                field: "msg".to_string(),
                pattern_id: "scan_raw_secret".to_string(),
                policy: "Redact".to_string(),
                apply_at: "AtSearch".to_string(),
                ..Default::default()
            }],
        )
        .unwrap();
    }

    /// The digest the leader sends for `stream`, from the request it builds for a scan node.
    fn leader_digest(stream: &str) -> Option<String> {
        let req = config::datafusion::request::Request {
            org_id: ORG.to_string(),
            ..Default::default()
        };
        let nodes = RemoteScanNodes::new(
            req,
            vec![],
            Default::default(),
            Default::default(),
            false,
            opentelemetry::Context::new(),
        );
        nodes
            .get_remote_node(&TableReference::from(stream))
            .get_flight_search_request(0)
            .sdr_digest
    }

    fn scan_stream(stream_name: &str) -> ScanStream<'_> {
        ScanStream {
            trace_id: "t",
            org_id: ORG,
            stream_type: StreamType::Logs,
            stream_name,
        }
    }

    #[tokio::test]
    async fn a_raw_stream_is_scanned_as_unprotected() {
        protect(global_manager(), "app");
        let schema = Schema::new(vec![Field::new("msg", DataType::Utf8, true)]);
        let load = |raw| ScanRedaction::load("t", ORG, StreamType::Logs, "app", &schema, raw, None);

        let redacted = load(false).await.unwrap();
        assert!(redacted.udfs().contains_key("msg"));
        assert!(redacted.redacted_columns().contains("msg"));

        let raw = load(true).await.unwrap();
        assert!(!raw.is_protected());
        assert!(raw.udfs().is_empty());
        assert!(raw.redacted_columns().is_empty());
    }

    #[tokio::test]
    async fn an_equal_digest_scans_without_a_resync() {
        protect(global_manager(), "digest_equal");
        let expected = leader_digest("digest_equal").unwrap();
        assert!(!expected.is_empty());
        let follower = PatternManager::empty();
        protect(&follower, "digest_equal");
        let resyncs = AtomicUsize::new(0);
        let stream = scan_stream("digest_equal");
        let got = verified_protection(&follower, &stream, Some(&expected), || async {
            resyncs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(got.unwrap().fields, ["msg"]);
        assert_eq!(resyncs.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_stale_scan_node_refuses_with_503_unless_one_resync_heals_it() {
        protect(global_manager(), "digest_stale");
        let expected = leader_digest("digest_stale").unwrap();
        let follower = PatternManager::empty();
        protect(&follower, "digest_stale");
        follower.remove_stream_associations(ORG, StreamType::Logs, "digest_stale");
        let stream = scan_stream("digest_stale");

        let resyncs = AtomicUsize::new(0);
        let err = verified_protection(&follower, &stream, Some(&expected), || async {
            resyncs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap_err();
        assert_eq!(resyncs.load(Ordering::SeqCst), 1);
        assert!(
            matches!(&err, Error::ErrorCode(ErrorCodes::ServiceUnavailable(reason))
                if reason.starts_with(SDR_STATE_MISMATCH)),
            "{err}"
        );
        assert!(err.to_unavailable_status().is_some());

        let got = verified_protection(&follower, &stream, Some(&expected), || async {
            resyncs.fetch_add(1, Ordering::SeqCst);
            protect(&follower, "digest_stale");
            Ok(())
        })
        .await
        .unwrap();
        assert_eq!(got.unwrap().fields, ["msg"]);
        assert_eq!(resyncs.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_legacy_leader_or_a_raw_read_skips_the_check() {
        let follower = PatternManager::empty();
        let resyncs = AtomicUsize::new(0);
        let stream = scan_stream("digest_legacy");
        let got = verified_protection(&follower, &stream, None, || async {
            resyncs.fetch_add(1, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(got.is_none());
        assert_eq!(resyncs.load(Ordering::SeqCst), 0);

        protect(global_manager(), "digest_raw");
        let schema = Schema::new(vec![Field::new("msg", DataType::Utf8, true)]);
        let scan = ScanRedaction::load(
            "t",
            ORG,
            StreamType::Logs,
            "digest_raw",
            &schema,
            true,
            Some("not-the-local-digest"),
        )
        .await
        .unwrap();
        assert!(!scan.is_protected());
    }
}
