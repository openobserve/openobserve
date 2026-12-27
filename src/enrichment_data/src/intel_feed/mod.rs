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

//! One threat-intel feed sync (design 28): fetch, admit, write fenced batches, then expire.

pub mod client;

use std::collections::HashSet;

use config::utils::time::now_micros;
use infra::table::{
    security_intel_feeds::Model as Feed,
    security_intel_indicators::{
        self as store, BatchCounts, Expiry, FeedClaim, FeedFence, IndicatorWrite, value_key,
    },
};
use o2_enterprise::enterprise::security::intel::feeds::{
    EXPIRED_RETENTION_MICROS, FeedHealth, FeedKind, FeedSettings, HealthStatus,
    MAX_FEED_INDICATORS, MAX_PAGES, SkipReason, SyncMode, admit,
    connectors::{Connector, FeedRequest, FeedResponse},
    is_full_sync,
};

use self::client::Fetch;

/// Rows per fenced write.
const WRITE_BATCH: usize = 1_000;
const FENCED_OUT: &str = "the feed was synced by a newer run; this run wrote nothing more";
const FEED_DELETED: &str = "the feed was deleted; this run wrote nothing";
const FEED_REPLACED: &str = "the feed's source was changed; this run wrote nothing";

/// What a sync leaves on its feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncOutcome {
    pub health: FeedHealth,
    pub cursor: Option<String>,
    pub last_full_sync_at: Option<i64>,
    /// A stored indicator changed, so a matcher snapshot of the org is stale.
    pub changed: bool,
    /// The fence the run wrote under; its outcome is recorded only while it still holds.
    pub fence: Option<FeedFence>,
}

impl SyncOutcome {
    pub fn failed(&self) -> bool {
        self.health.status == HealthStatus::Error
    }
}

/// The indicators of one sync, deduped across its pages and written in batches.
struct Writer<'a> {
    fence: &'a FeedFence,
    feed_id: &'a str,
    started_at: i64,
    cap: u64,
    seen: HashSet<String>,
    pending: Vec<IndicatorWrite>,
    kept: u64,
    counts: BatchCounts,
}

impl Writer<'_> {
    fn take(&mut self, health: &mut FeedHealth, admitted: Result<IndicatorWrite, SkipReason>) {
        let row = match admitted {
            Ok(row) => row,
            Err(reason) => return health.skipped.add(reason),
        };
        let key = value_key(&row.kind, &row.value);
        if self.seen.contains(&key) {
            return health.skipped.add(SkipReason::Duplicate);
        }
        // Past the cap a key is not kept, so the set stays as small as the rows written.
        if self.kept >= self.cap {
            return health.skipped.add(SkipReason::OverCap);
        }
        self.seen.insert(key);
        self.kept += 1;
        self.pending.push(row);
    }

    /// Writes what is pending once a batch is full, or everything when `all`.
    async fn flush(&mut self, all: bool) -> Result<(), String> {
        while self.pending.len() >= WRITE_BATCH || (all && !self.pending.is_empty()) {
            let at = self.pending.len().min(WRITE_BATCH);
            let batch: Vec<IndicatorWrite> = self.pending.drain(..at).collect();
            let counts = store::write_batch(
                self.fence,
                self.feed_id,
                &batch,
                self.started_at,
                now_micros(),
            )
            .await
            .map_err(|e| format!("storing indicators failed: {e}"))?
            .ok_or(FENCED_OUT)?;
            self.counts.added += counts.added;
            self.counts.updated += counts.updated;
            self.counts.unchanged += counts.unchanged;
            self.counts.revoked += counts.revoked;
            self.counts.expired += counts.expired;
        }
        Ok(())
    }
}

/// Runs one sync of `feed` until `deadline`; every failure ends up in the outcome's health.
pub async fn sync<F: Fetch>(
    fetcher: &F,
    feed: &Feed,
    deadline: tokio::time::Instant,
) -> SyncOutcome {
    let started_at = now_micros();
    let previous = FeedHealth::read(feed.health.as_deref());
    let full = FeedKind::parse(&feed.kind).is_none_or(|kind| {
        is_full_sync(
            kind,
            feed.cursor.as_deref(),
            feed.last_full_sync_at,
            started_at,
        )
    });
    let mut health = FeedHealth {
        mode: Some(if full {
            SyncMode::Full
        } else {
            SyncMode::Incremental
        }),
        last_success_at: previous.last_success_at,
        ..Default::default()
    };
    let mut outcome = SyncOutcome {
        health: FeedHealth::default(),
        cursor: feed.cursor.clone(),
        last_full_sync_at: feed.last_full_sync_at,
        changed: false,
        fence: None,
    };
    let read = match claim(feed).await {
        Ok(fence) => {
            let read = run(
                fetcher,
                feed,
                &fence,
                full,
                started_at,
                deadline,
                &mut health,
                &mut outcome,
            )
            .await;
            outcome.fence = Some(fence);
            read
        }
        Err(e) => Err(e),
    };
    let finished_at = now_micros();
    health.last_sync_at = Some(finished_at);
    health.duration_ms = (finished_at - started_at) / 1_000;
    match read {
        Ok(()) => {
            health.last_success_at = Some(finished_at);
            health.settle_success();
        }
        Err(error) => {
            health.status = HealthStatus::Error;
            health.error = Some(error);
        }
    }
    outcome.health = health;
    outcome
}

/// The feed's write fence, taken only while the feed exists and still reads the source `feed` read.
async fn claim(feed: &Feed) -> Result<FeedFence, String> {
    match FeedFence::claim_for(feed).await {
        Ok(FeedClaim::Held(fence)) => Ok(fence),
        Ok(FeedClaim::Deleted) => Err(FEED_DELETED.to_string()),
        Ok(FeedClaim::Replaced) => Err(FEED_REPLACED.to_string()),
        Err(e) => Err(format!("the feed's write fence could not be taken: {e}")),
    }
}

#[allow(clippy::too_many_arguments)]
async fn run<F: Fetch>(
    fetcher: &F,
    feed: &Feed,
    fence: &FeedFence,
    full: bool,
    started_at: i64,
    deadline: tokio::time::Instant,
    health: &mut FeedHealth,
    outcome: &mut SyncOutcome,
) -> Result<(), String> {
    let settings = FeedSettings::stored(feed)?;
    let since = if full { None } else { feed.cursor.as_deref() };
    let (mut connector, first) = Connector::start(&settings, since)?;
    let mut writer = Writer {
        fence,
        feed_id: &feed.id,
        started_at,
        cap: MAX_FEED_INDICATORS,
        seen: HashSet::new(),
        pending: Vec::new(),
        kept: 0,
        counts: BatchCounts::default(),
    };
    let read = read_pages(
        fetcher,
        &settings,
        &mut connector,
        first,
        deadline,
        health,
        &mut writer,
    )
    .await;
    let written = writer.flush(true).await;
    let counts = writer.counts;
    health.added = counts.added;
    health.updated = counts.updated;
    health.unchanged = counts.unchanged;
    health.revoked = counts.revoked;
    health.expired = counts.expired;
    outcome.changed = counts.added + counts.updated + counts.revoked + counts.expired > 0;
    let complete = read.is_ok() && written.is_ok();
    // An empty full read would withdraw the whole feed, so it is a failure that changes nothing.
    let empty = complete && full && writer.kept == 0;
    let withdraw = (complete && full && !empty).then_some(started_at);
    let now = now_micros();
    let expiry = Expiry {
        now,
        withdraw_unseen_before: withdraw,
        purge_before: now - EXPIRED_RETENTION_MICROS,
    };
    let mut expired_ok = Ok(());
    if !matches!(&written, Err(e) if e == FENCED_OUT) {
        match store::expire(fence, &feed.id, expiry).await {
            Ok(Some(expired)) => {
                health.expired += expired.expired;
                health.withdrawn = expired.withdrawn;
                outcome.changed |= expired.expired + expired.withdrawn + expired.purged > 0;
            }
            Ok(None) => return Err(FENCED_OUT.to_string()),
            Err(e) => expired_ok = Err(format!("expiring the feed's indicators failed: {e}")),
        }
    }
    health.active = store::count_active(&feed.org_id, &feed.id)
        .await
        .unwrap_or_default();
    verdict(read, written, expired_ok, empty)?;
    outcome.cursor = connector.cursor().map(str::to_string);
    if full {
        outcome.last_full_sync_at = Some(started_at);
    }
    Ok(())
}

/// A sync succeeds only when its read, its writes and its expiry pass all did, and it found rows.
fn verdict(
    read: Result<(), String>,
    written: Result<(), String>,
    expired: Result<(), String>,
    empty: bool,
) -> Result<(), String> {
    read?;
    written?;
    expired?;
    if empty {
        return Err("the source returned no valid indicator, so nothing was withdrawn".to_string());
    }
    Ok(())
}

async fn read_pages<F: Fetch>(
    fetcher: &F,
    settings: &FeedSettings,
    connector: &mut Connector,
    first: FeedRequest,
    deadline: tokio::time::Instant,
    health: &mut FeedHealth,
    writer: &mut Writer<'_>,
) -> Result<(), String> {
    let mut next = Some(first);
    let mut pages = 0;
    while let Some(request) = next.take() {
        pages += 1;
        if pages > MAX_PAGES {
            return Err(format!("the source had more than {MAX_PAGES} pages"));
        }
        let fetched = tokio::time::timeout_at(deadline, fetcher.fetch(&request))
            .await
            .map_err(|_| "the sync ran past its time budget".to_string())??;
        let advance = connector.advance(FeedResponse {
            url: &fetched.url,
            body: &fetched.body,
            date_added_last: fetched.date_added_last.as_deref(),
        })?;
        health.skipped.merge(&advance.skipped);
        for indicator in advance.indicators {
            writer.take(health, admit(settings, indicator));
        }
        writer.flush(false).await?;
        next = advance.next;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{collections::HashMap, sync::Mutex};

    use super::{client::Fetched, *};

    /// Recorded answers by URL; a missing URL answers like a server error.
    #[derive(Default)]
    struct Recorded {
        answers: HashMap<String, Result<String, String>>,
        asked: Mutex<Vec<String>>,
    }

    impl Recorded {
        fn answer(mut self, url: &str, body: &str) -> Self {
            self.answers.insert(url.to_string(), Ok(body.to_string()));
            self
        }

        fn fail(mut self, url: &str, error: &str) -> Self {
            self.answers.insert(url.to_string(), Err(error.to_string()));
            self
        }
    }

    impl Fetch for Recorded {
        async fn fetch(&self, request: &FeedRequest) -> Result<Fetched, String> {
            self.asked.lock().unwrap().push(request.url.clone());
            match self.answers.get(&request.url) {
                Some(Ok(body)) => Ok(Fetched {
                    url: request.url.clone(),
                    body: body.clone().into_bytes(),
                    date_added_last: None,
                }),
                Some(Err(e)) => Err(e.clone()),
                None => Err(format!("{} answered 500", request.url)),
            }
        }
    }

    const FEODO: &str = "https://feodotracker.abuse.ch/downloads/ipblocklist.csv";

    /// The feed, stored, since a sync writes only while its feed exists.
    async fn feed(id: &str, kind: &str, url: &str) -> Feed {
        let feed = unstored(id, kind, url);
        infra::table::security_intel_feeds::insert_on(
            infra::db::get_orm_client_rw().await,
            feed.clone(),
        )
        .await
        .unwrap();
        feed
    }

    fn unstored(id: &str, kind: &str, url: &str) -> Feed {
        Feed {
            id: id.to_string(),
            org_id: "feeds_org".to_string(),
            name: id.to_string(),
            kind: kind.to_string(),
            url: url.to_string(),
            collection: None,
            auth_header: None,
            auth_value: None,
            cadence_minutes: 60,
            jitter_minutes: 5,
            enabled: true,
            confidence: 75,
            severity: "high".to_string(),
            tlp: "clear".to_string(),
            cursor: None,
            last_full_sync_at: None,
            health: None,
            failures: 0,
            content_changed_at: None,
            created_by: "a@b.c".to_string(),
            created_at: 0,
            updated_at: 0,
        }
    }

    fn later() -> tokio::time::Instant {
        tokio::time::Instant::now() + std::time::Duration::from_secs(60)
    }

    fn unique(prefix: &str) -> String {
        format!("{prefix}_{}", config::ider::generate_trace_id())
    }

    #[tokio::test]
    async fn a_full_sync_adds_then_withdraws_what_the_source_dropped() {
        crate::meta_store().await;
        let id = unique("feodo");
        let mut feodo = feed(&id, "feodo", FEODO).await;
        let first =
            Recorded::default().answer(FEODO, "# ip\n1.2.3.4\n5.6.7.8\nnot-an-ip\n1.2.3.4\n");
        let done = sync(&first, &feodo, later()).await;
        let health = &done.health;
        assert_eq!(health.status, HealthStatus::Warning, "{health:?}");
        assert_eq!((health.added, health.active, health.withdrawn), (2, 2, 0));
        assert_eq!((health.skipped.invalid, health.skipped.duplicate), (1, 1));
        assert!(done.changed && done.last_full_sync_at.is_some());

        feodo.last_full_sync_at = done.last_full_sync_at;
        let second = Recorded::default().answer(FEODO, "1.2.3.4\n9.9.9.9\n");
        let done = sync(&second, &feodo, later()).await;
        let health = &done.health;
        assert_eq!(health.status, HealthStatus::Ok, "{health:?}");
        assert_eq!(
            (
                health.added,
                health.unchanged,
                health.withdrawn,
                health.active
            ),
            (1, 1, 1, 2)
        );
        let rows = store::lookup("feeds_org", "ip", "5.6.7.8").await.unwrap();
        assert_eq!(rows[0].status, store::STATUS_WITHDRAWN);
        assert_eq!(rows[0].severity, "high");
    }

    #[tokio::test]
    async fn an_empty_or_broken_full_read_withdraws_nothing() {
        crate::meta_store().await;
        let id = unique("feodo_empty");
        let feodo = feed(&id, "feodo", FEODO).await;
        sync(
            &Recorded::default().answer(FEODO, "1.2.3.4\n"),
            &feodo,
            later(),
        )
        .await;
        let empty = sync(
            &Recorded::default().answer(FEODO, "# nothing today\n"),
            &feodo,
            later(),
        )
        .await;
        assert!(empty.failed());
        assert!(empty.health.error.unwrap().contains("no valid indicator"));
        assert_eq!((empty.health.withdrawn, empty.health.active), (0, 1));
        let broken = sync(
            &Recorded::default().fail(FEODO, "feodotracker answered 503"),
            &feodo,
            later(),
        )
        .await;
        assert!(broken.failed());
        assert_eq!((broken.health.withdrawn, broken.health.active), (0, 1));
        assert_eq!(broken.cursor, None);
    }

    #[tokio::test]
    async fn an_incomplete_paged_read_keeps_its_pages_and_its_cursor() {
        crate::meta_store().await;
        let base = "https://otx.alienvault.com";
        let page1 = format!(
            "{base}/api/v1/pulses/subscribed?limit=50&modified_since=2024-05-01T00%3A00%3A00"
        );
        let page2 = format!("{base}/api/v1/pulses/subscribed?limit=50&page=2");
        let id = unique("otx");
        let mut otx = feed(&id, "otx", base).await;
        otx.cursor = Some("2024-05-01T00:00:00".to_string());
        otx.last_full_sync_at = Some(now_micros());
        let body = format!(
            r#"{{"next": "{page2}", "results": [{{"id": "p1", "modified": "2024-05-02T00:00:00", "indicators": [{{"indicator": "198.51.100.1", "type": "IPv4"}}]}}]}}"#
        );
        let source = Recorded::default()
            .answer(&page1, &body)
            .fail(&page2, "otx answered 503");
        let done = sync(&source, &otx, later()).await;
        assert!(done.failed());
        assert_eq!(done.health.mode, Some(SyncMode::Incremental));
        assert_eq!((done.health.added, done.health.active), (1, 1));
        assert_eq!(
            done.cursor.as_deref(),
            Some("2024-05-01T00:00:00"),
            "the cursor waits for a complete read"
        );
        assert_eq!(source.asked.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_deleted_feed_writes_nothing_even_with_a_newer_fence() {
        crate::meta_store().await;
        let id = unique("feodo_deleted");
        let gone = unstored(&id, "feodo", FEODO);
        let source = Recorded::default().answer(FEODO, "1.2.3.4\n");
        let done = sync(&source, &gone, later()).await;
        assert!(done.failed());
        assert!(done.health.error.unwrap().contains("deleted"));
        assert!(!done.changed && source.asked.lock().unwrap().is_empty());
        assert_eq!(store::count_active("feeds_org", &id).await.unwrap(), 0);
    }

    fn row(value: &str) -> IndicatorWrite {
        IndicatorWrite {
            kind: "ip".to_string(),
            value: value.to_string(),
            valid_until: None,
            revoked: false,
            confidence: 50,
            severity: "low".to_string(),
            tlp: "clear".to_string(),
            tags: "[]".to_string(),
            source_ref: None,
        }
    }

    #[tokio::test]
    async fn a_run_of_a_replaced_source_never_fences_out_the_new_one() {
        use infra::table::security_intel_feeds as feeds;

        crate::meta_store().await;
        let id = unique("replaced");
        let a = feed(&id, "feodo", FEODO).await;
        let FeedClaim::Held(in_flight) = FeedFence::claim_for(&a).await.unwrap() else {
            panic!("the feed exists, so its first run holds the fence");
        };
        let mut b = a.clone();
        b.url = "https://feodotracker.abuse.ch/downloads/ipblocklist_recommended.txt".to_string();
        let db = infra::db::get_orm_client_rw().await;
        assert!(feeds::update_settings_on(db, &a, &b).await.unwrap());
        FeedFence::advance_on(db, &a.org_id, &id).await.unwrap();
        assert!(
            store::write_batch(&in_flight, &id, &[row("6.6.6.6")], 1, 1)
                .await
                .unwrap()
                .is_none(),
            "the edit fences out the run of the old source still writing"
        );

        let FeedClaim::Held(current) = FeedFence::claim_for(&b).await.unwrap() else {
            panic!("the new source's run holds the fence");
        };
        let source = Recorded::default().answer(FEODO, "198.51.100.77\n");
        let stale = sync(&source, &a, later()).await;
        assert!(stale.failed() && stale.fence.is_none());
        assert!(stale.health.error.unwrap().contains("source was changed"));
        assert!(source.asked.lock().unwrap().is_empty());
        assert!(
            store::write_batch(&current, &id, &[row("7.7.7.7")], 1, 1)
                .await
                .unwrap()
                .is_some(),
            "the old source's run left the new run's fence alone"
        );
        assert!(
            store::lookup("feeds_org", "ip", "198.51.100.77")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn the_seen_set_stops_growing_at_the_cap() {
        crate::meta_store().await;
        let fence = FeedFence::claim("feeds_org", &unique("capped"))
            .await
            .unwrap();
        let mut writer = Writer {
            fence: &fence,
            feed_id: "capped",
            started_at: 0,
            cap: 2,
            seen: HashSet::new(),
            pending: Vec::new(),
            kept: 0,
            counts: BatchCounts::default(),
        };
        let mut health = FeedHealth::default();
        for i in 0..100 {
            let row = IndicatorWrite {
                kind: "ip".to_string(),
                value: format!("10.0.0.{i}"),
                valid_until: None,
                revoked: false,
                confidence: 50,
                severity: "low".to_string(),
                tlp: "clear".to_string(),
                tags: "[]".to_string(),
                source_ref: None,
            };
            writer.take(&mut health, Ok(row));
        }
        assert_eq!((writer.kept, writer.seen.len()), (2, 2));
        assert_eq!(health.skipped.over_cap, 98);
    }

    #[test]
    fn a_failed_expiry_pass_fails_the_sync_so_its_cursor_stays() {
        let failed = Err("expiring the feed's indicators failed: locked".to_string());
        assert_eq!(verdict(Ok(()), Ok(()), failed.clone(), false), failed);
        assert_eq!(verdict(Ok(()), Ok(()), Ok(()), false), Ok(()));
        assert!(verdict(Ok(()), Ok(()), Ok(()), true).is_err());
    }

    #[tokio::test]
    async fn a_sync_whose_fence_was_taken_over_writes_nothing() {
        crate::meta_store().await;
        let id = unique("fenced");
        let stale = FeedFence::claim("feeds_org", &id).await.unwrap();
        let _newer = FeedFence::claim("feeds_org", &id).await.unwrap();
        let row = IndicatorWrite {
            kind: "ip".to_string(),
            value: "7.7.7.7".to_string(),
            valid_until: None,
            revoked: false,
            confidence: 50,
            severity: "low".to_string(),
            tlp: "clear".to_string(),
            tags: "[]".to_string(),
            source_ref: None,
        };
        let written = store::write_batch(&stale, &id, &[row], 1, 1).await.unwrap();
        assert!(written.is_none());
        let expiry = Expiry {
            now: 1,
            withdraw_unseen_before: Some(1),
            purge_before: 0,
        };
        assert!(store::expire(&stale, &id, expiry).await.unwrap().is_none());
        assert_eq!(store::count_active("feeds_org", &id).await.unwrap(), 0);
    }
}
