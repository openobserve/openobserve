// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use infra::table::{alert_incidents, entity::alert_incidents::ActiveModel};
use o2_enterprise::enterprise::common::config::with_incidents_v2;
use sea_orm::{ActiveModelTrait, Set};
use serde_json::json;

use super::{super::declare::tests::initialize_meta_store, *};

const START: i64 = 1_700_000_000_000_000 / BUCKET_US * BUCKET_US;

#[tokio::test]
async fn s42_insights_percentiles_start_at_ten_verified_samples() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = START;
        for offset in 0..11 {
            let verified = (offset < 10).then_some(at + 100 * (offset + 1));
            incident(&org, at + offset, verified, false, false).await;
        }

        let below = get(&org, query(at, at + 8), false).await.unwrap();
        let below = mitigation(&below);
        assert_eq!(below.n, 9);
        assert_eq!(
            below.raw.as_ref().unwrap(),
            &(1..=9).map(|n| 100 * n).collect::<Vec<_>>()
        );
        assert_eq!((below.median, below.p90), (None, None));

        let enough = get(&org, query(at, at + 10), false).await.unwrap();
        let enough = mitigation(&enough);
        assert_eq!(enough.n, 10);
        assert_eq!(enough.not_verified, 1);
        assert_eq!(enough.raw, None);
        assert_eq!((enough.median, enough.p90), (Some(550), Some(910)));
    })
    .await;
}

#[tokio::test]
async fn s42_insights_case_guard_fences_the_cache() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = START;
        incident(&org, at, Some(at + 100), false, false).await;
        incident(&org, at + 1, Some(at + 200), true, false).await;
        incident(&org, at + 2, Some(at + 300), false, true).await;
        let query = query(at, at + 10);

        let guarded = get(&org, query.clone(), true).await.unwrap();
        assert_eq!(
            mitigation(&guarded).raw.as_deref(),
            Some([100, 200].as_slice())
        );
        assert!(
            CACHE
                .lock()
                .get(&CacheKey::new(&org, &query, true))
                .is_some()
        );

        let ordinary = get(&org, query, false).await.unwrap();
        assert_eq!(mitigation(&ordinary).raw.as_deref(), Some([100].as_slice()));
    })
    .await;
}

#[tokio::test]
async fn s42_insights_cached_rows_are_rechecked_after_reclassification() {
    if !postgres().await {
        return;
    }
    with_incidents_v2(true, async {
        let org = config::ider::generate();
        let at = START;
        let row = incident(&org, at, Some(at + 100), false, false).await;
        let query = query(at, at + 1);
        let ordinary = get(&org, query.clone(), false).await.unwrap();
        assert_eq!(mitigation(&ordinary).n, 1);
        assert!(
            CACHE
                .lock()
                .get(&CacheKey::new(&org, &query, false))
                .is_some()
        );

        let mut active = ActiveModel::from(row);
        active.security_case = Set(true);
        active.update(get_orm_client_rw().await).await.unwrap();

        let ordinary = get(&org, query, false).await.unwrap();
        assert_eq!(mitigation(&ordinary).n, 0);
    })
    .await;
}

async fn postgres() -> bool {
    if std::env::var("ZO_META_STORE").as_deref() != Ok("postgres") {
        eprintln!("skipped: set ZO_META_STORE=postgres for s42 Insights tests");
        return false;
    }
    initialize_meta_store().await
}

async fn incident(
    org: &str,
    at: i64,
    mitigated_at: Option<i64>,
    security_case: bool,
    archived: bool,
) -> infra::table::entity::alert_incidents::Model {
    let row = alert_incidents::create(
        org,
        "P2",
        json!({"service": "checkout"}),
        "AlertId",
        at,
        None,
    )
    .await
    .unwrap();
    let mut active = ActiveModel::from(row);
    active.impact_start_at = Set(Some(START));
    active.mitigated_at = Set(mitigated_at);
    active.resolved_at = Set(Some(at + 1_000));
    active.status = Set("resolved".to_owned());
    active.security_case = Set(security_case);
    active.archived_at = Set(archived.then_some(at + 2_000));
    active.update(get_orm_client_rw().await).await.unwrap()
}

fn query(start_time: i64, end_time: i64) -> InsightsQuery {
    InsightsQuery {
        start_time,
        end_time,
        team: None,
        service: Some("checkout".to_owned()),
    }
}

fn mitigation(response: &InsightsResponse) -> &TimeAggregate {
    response
        .times
        .iter()
        .find(|cell| cell.metric == TimeMetric::Mitigate && cell.severity == IncidentSeverity::P2)
        .unwrap()
}
