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

use std::sync::Mutex;

use config::{
    ider::ksuid,
    meta::{
        secret_store::{BindRequest, ConsumerType, Decision, SecretErrorCode, SecretStoreAuthz},
        synthetics::{Synthetic, SyntheticType},
        synthetics_variables::SyntheticsVariableRequest,
    },
};
use infra::{
    db::get_orm_client_rw,
    table::{
        org_secrets::{self, PrivateLocations},
        secret_consumer_auth,
        synthetics_variables::{self, SyntheticsVariableRecord},
    },
};
use sea_orm::{ConnectionTrait, DatabaseBackend, Statement};
use serde_json::json;

use crate::{
    job_api::{self, ConfigError},
    service::{self, CheckSaveActor, CheckSecretRefusal, composition_lock},
    store_ref_tests::{AllowAll, Answer, CHILD_APP_NAME_PREFIX, HOST, Store, VALUE, run_in_child},
};

const EDITOR: &str = "editor";
const ROLE: &str = "member";

struct RecordingAuthz {
    decision: Decision,
    calls: Mutex<Vec<[String; 5]>>,
}

impl RecordingAuthz {
    fn new(decision: Decision) -> Self {
        Self {
            decision,
            calls: Mutex::default(),
        }
    }
}

impl SecretStoreAuthz for RecordingAuthz {
    fn check_strict<'s, 'a, 'b, 'c, 'd, 'e, 'at>(
        &'s self,
        org: &'a str,
        user: &'b str,
        role: &'c str,
        object: &'d str,
        verb: &'e str,
    ) -> Answer<'at, Decision>
    where
        's: 'at,
        'a: 'at,
        'b: 'at,
        'c: 'at,
        'd: 'at,
        'e: 'at,
        Self: 'at,
    {
        Box::pin(async move {
            assert_no_write_transaction().await;
            self.calls
                .lock()
                .unwrap()
                .push([org, user, role, object, verb].map(str::to_owned));
            Ok(self.decision)
        })
    }

    fn list_objects<'s, 'a, 'b, 'c, 'd, 'e, 'at>(
        &'s self,
        org: &'a str,
        user: &'b str,
        role: &'c str,
        object_type: &'d str,
        verb: &'e str,
    ) -> Answer<'at, Vec<String>>
    where
        's: 'at,
        'a: 'at,
        'b: 'at,
        'c: 'at,
        'd: 'at,
        'e: 'at,
        Self: 'at,
    {
        AllowAll.list_objects(org, user, role, object_type, verb)
    }
}

impl Store {
    async fn save_bound(&self, secret_id: &str) -> Synthetic {
        let secret = org_secrets::get_secret_in(get_orm_client_rw().await, &self.org, secret_id)
            .await
            .unwrap()
            .unwrap();
        let body = http_check(self, "Authorization", "Bearer {{secrets.X}}");
        self.save(body, &secret).await.unwrap()
    }

    async fn resolve_check(&self, check: &Synthetic) -> anyhow::Result<job_api::ResolveResponse> {
        let (job_id, token) = self.lease(check).await;
        self.resolve(&job_id, Some(&token)).await
    }

    /// Re-saves `check` as the editor with its ref unchanged and no new binds.
    async fn resave(&self, check: &Synthetic) -> anyhow::Result<()> {
        let mut body = check.clone();
        body.config["headers"][0]["value"] = json!("Bearer {{secrets.X}}");
        let editor = CheckSaveActor {
            user_id: EDITOR,
            role: ROLE,
            authz: &AllowAll,
            automated: false,
        };
        service::update_synthetic_with_binds(
            &self.org,
            &check.id,
            body,
            EDITOR,
            Some(editor),
            Vec::new(),
        )
        .await
        .map(|_| ())
    }

    async fn create_path(&self) -> String {
        service::create_variable(&self.org, None, path_request("before"), "user")
            .await
            .unwrap()
            .id
    }

    async fn edit_path(
        &self,
        id: &str,
        value: &str,
        authz: &dyn SecretStoreAuthz,
    ) -> anyhow::Result<Option<BindRequest>> {
        let actor = CheckSaveActor {
            user_id: EDITOR,
            role: ROLE,
            authz,
            automated: false,
        };
        let (updated, request) = service::update_variable_with_actor(
            &self.org,
            None,
            id,
            path_request(value),
            false,
            Some(actor),
        )
        .await?;
        assert!(updated.is_some());
        Ok(request)
    }

    async fn stored_variable(&self, id: &str) -> SyntheticsVariableRecord {
        synthetics_variables::get(get_orm_client_rw().await, &self.org, id)
            .await
            .unwrap()
            .unwrap()
    }

    async fn auth(&self, check: &Synthetic) -> Option<secret_consumer_auth::Model> {
        secret_consumer_auth::get_in(
            get_orm_client_rw().await,
            &self.org,
            ConsumerType::SyntheticsCheck.as_str(),
            &check.id,
        )
        .await
        .unwrap()
    }
}

async fn assert_no_write_transaction() {
    let row = get_orm_client_rw()
        .await
        .query_one(Statement::from_string(
            DatabaseBackend::Postgres,
            "SELECT current_setting('application_name') AS app, EXISTS(
                SELECT 1 FROM pg_stat_activity
                WHERE application_name = current_setting('application_name')
                  AND pid <> pg_backend_pid() AND xact_start IS NOT NULL
            ) AS open_transaction",
        ))
        .await
        .unwrap()
        .unwrap();
    assert!(
        row.try_get::<String>("", "app")
            .unwrap()
            .starts_with(CHILD_APP_NAME_PREFIX)
    );
    assert!(!row.try_get::<bool>("", "open_transaction").unwrap());
}

async fn write_without_resigning(row: &SyntheticsVariableRecord) {
    assert!(
        synthetics_variables::update(get_orm_client_rw().await, row)
            .await
            .unwrap()
    );
}

fn http_check(store: &Store, header: &str, value: &str) -> Synthetic {
    Synthetic {
        name: format!("http-{}", ksuid()),
        check_type: SyntheticType::Http,
        target: format!("{HOST}/{{{{PATH}}}}"),
        config: json!({"method": "GET", "headers": [{"name": header, "value": value}]}),
        locations: vec![store.public.clone()],
        alert_if_fails: 1,
        ..Default::default()
    }
}

fn path_request(value: &str) -> SyntheticsVariableRequest {
    SyntheticsVariableRequest {
        name: "PATH".into(),
        value: Some(value.into()),
        ..Default::default()
    }
}

fn assert_delivery_stale(error: &anyhow::Error) {
    assert_eq!(
        error.downcast_ref::<ConfigError>().map(|e| e.status_reason),
        Some("secret_error:delivery_stale"),
        "{error:#}"
    );
}

fn assert_bind_request(request: Option<BindRequest>) {
    assert_eq!(
        request,
        Some(BindRequest {
            saved_by: EDITOR.into(),
            refs: Vec::new(),
        })
    );
}

async fn in_child<F: std::future::Future<Output = ()>>(name: &str, body: impl FnOnce() -> F) {
    run_in_child(&format!("variable_resign_tests::{name}"), &[], body).await;
}

#[tokio::test]
async fn direct_edit_stales_and_resigning_requires_the_signed_preimage() {
    in_child(
        "direct_edit_stales_and_resigning_requires_the_signed_preimage",
        || async {
            let store = Store::new().await;
            let path = store.create_path().await;
            let secret = store.secret("X", PrivateLocations::Off).await;
            let check = store.save_bound(&secret.id).await;
            let signed = store.stored_variable(&path).await;
            let auth = store.auth(&check).await.unwrap();

            write_without_resigning(&SyntheticsVariableRecord {
                value: "unsigned".into(),
                updated_at: signed.updated_at + 1,
                ..signed.clone()
            })
            .await;
            assert_delivery_stale(&store.resolve_check(&check).await.unwrap_err());

            let request = store
                .edit_path(&path, "still-stale", &AllowAll)
                .await
                .unwrap();
            assert!(request.is_none());
            assert_eq!(store.auth(&check).await, Some(auth));
            assert_delivery_stale(&store.resolve_check(&check).await.unwrap_err());

            store.resave(&check).await.unwrap();
            let resolved = store.resolve_check(&check).await.unwrap();
            assert_eq!(resolved.synthetic.target, format!("{HOST}/still-stale"));
            assert_eq!(
                resolved.synthetic.config["headers"][0]["value"],
                format!("Bearer {VALUE}")
            );
        },
    )
    .await;
}

#[tokio::test]
async fn edit_without_secret_use_leaves_variable_unchanged() {
    in_child(
        "edit_without_secret_use_leaves_variable_unchanged",
        || async {
            let store = Store::new().await;
            let path = store.create_path().await;
            let secret = store.secret("X", PrivateLocations::Off).await;
            let check = store.save_bound(&secret.id).await;
            let before = store.stored_variable(&path).await;
            let auth = store.auth(&check).await;
            let denied = RecordingAuthz::new(Decision::Deny);

            let refused = store.edit_path(&path, "denied", &denied).await.unwrap_err();
            let refused = refused.downcast_ref::<CheckSecretRefusal>().unwrap();
            assert_eq!(refused.code, SecretErrorCode::VariableFeedsSecretConsumer);
            assert_eq!(refused.code.http_status(), Some(409));
            let usage = refused
                .usage
                .as_ref()
                .expect("the blocked checks are listed");
            let hops: Vec<_> = usage
                .iter()
                .flat_map(|entry| &entry.path)
                .map(|hop| (hop.consumer_type, hop.consumer_id.as_str()))
                .collect();
            assert_eq!(hops, [(ConsumerType::SyntheticsCheck, check.id.as_str())]);
            assert_eq!(store.stored_variable(&path).await, before);
            assert_eq!(store.auth(&check).await, auth);
        },
    )
    .await;
}

#[tokio::test]
async fn a_check_without_store_refs_needs_no_secret_authorization() {
    in_child(
        "a_check_without_store_refs_needs_no_secret_authorization",
        || async {
            let store = Store::new().await;
            let path = store.create_path().await;
            let check = service::create_synthetic(
                &store.org,
                http_check(&store, "Accept", "application/json"),
                "user",
            )
            .await
            .unwrap();
            let authz = RecordingAuthz::new(Decision::Deny);
            assert!(store.auth(&check).await.is_none());

            let request = store.edit_path(&path, "plain", &authz).await.unwrap();

            assert!(request.is_none());
            assert!(authz.calls.into_inner().unwrap().is_empty());
            assert!(store.auth(&check).await.is_none());
            let resolved = store.resolve_check(&check).await.unwrap();
            assert_eq!(resolved.synthetic.target, format!("{HOST}/plain"));
        },
    )
    .await;
}

#[tokio::test]
async fn a_store_ref_check_save_waits_for_a_variable_write_in_progress() {
    in_child(
        "a_store_ref_check_save_waits_for_a_variable_write_in_progress",
        || async {
            let store = Store::new().await;
            store.create_path().await;
            let secret = store.secret("X", PrivateLocations::Off).await;
            let check = store.save_bound(&secret.id).await;
            let wait = std::time::Duration::from_millis(500);

            let held = composition_lock::lock(&store.org).await.unwrap();
            let plain = service::create_synthetic(
                &store.org,
                http_check(&store, "Accept", "application/json"),
                "user",
            );
            assert!(tokio::time::timeout(wait, plain).await.is_ok());
            let create = store.save_bound(&secret.id);
            tokio::pin!(create);
            assert!(tokio::time::timeout(wait, &mut create).await.is_err());
            let update = store.resave(&check);
            tokio::pin!(update);
            assert!(tokio::time::timeout(wait, &mut update).await.is_err());
            held.release().await.unwrap();

            create.await;
            update.await.unwrap();
        },
    )
    .await;
}

#[tokio::test]
async fn resolve_sends_the_variable_values_its_digests_were_checked_on() {
    in_child(
        "resolve_sends_the_variable_values_its_digests_were_checked_on",
        || async {
            let store = Store::new().await;
            let path = store.create_path().await;
            let secret = store.secret("X", PrivateLocations::Off).await;
            let check = store.save_bound(&secret.id).await;
            let signed = store.stored_variable(&path).await;
            synthetics_variables::list_cached(get_orm_client_rw().await, &store.org)
                .await
                .unwrap();
            // Another node's write: this node's cache stays warm until its invalidation arrives.
            get_orm_client_rw()
                .await
                .execute(Statement::from_sql_and_values(
                    DatabaseBackend::Postgres,
                    "UPDATE synthetics_variables SET value = 'moved', updated_at = $1 WHERE id = $2",
                    [(signed.updated_at + 1).into(), path.clone().into()],
                ))
                .await
                .unwrap();
            store.resave(&check).await.unwrap();
            let cached = synthetics_variables::list_cached(get_orm_client_rw().await, &store.org)
                .await
                .unwrap();
            assert_eq!(cached[0].value, signed.value, "the cache must still hold the old row");

            let resolved = store.resolve_check(&check).await.unwrap();

            assert_eq!(resolved.synthetic.target, format!("{HOST}/moved"));
        },
    )
    .await;
}

/// One authorized edit re-signs every check under one strict check made outside the
/// transaction, one lock statement and no read of unrelated variables.
#[tokio::test]
async fn an_authorized_edit_resigns_every_check_in_one_batch() {
    in_child(
        "an_authorized_edit_resigns_every_check_in_one_batch",
        || async {
            use job_api::cost;
            let store = Store::new().await;
            let path = store.create_path().await;
            for name in ["UNRELATED_A", "UNRELATED_B", "UNRELATED_C"] {
                let request = SyntheticsVariableRequest {
                    name: name.into(),
                    value: Some("unused".into()),
                    ..Default::default()
                };
                service::create_variable(&store.org, None, request, "user")
                    .await
                    .unwrap();
            }
            let secret = store.secret("X", PrivateLocations::Off).await;
            let mut checks = Vec::new();
            for _ in 0..3 {
                let check = store.save_bound(&secret.id).await;
                let auth = store.auth(&check).await.unwrap();
                checks.push((check, auth));
            }
            for step in ["check_lock_statement", "org_variables_read"] {
                cost::take(&store.org, step);
            }
            let authz = RecordingAuthz::new(Decision::Allow);

            assert_bind_request(store.edit_path(&path, "after", &authz).await.unwrap());

            assert_eq!(
                authz.calls.into_inner().unwrap(),
                [[
                    store.org.clone(),
                    EDITOR.into(),
                    ROLE.into(),
                    format!("secrets:{}", secret.id),
                    "GET".into(),
                ]]
            );
            assert_eq!(cost::take(&store.org, "check_lock_statement"), 1);
            assert_eq!(cost::take(&store.org, "org_variables_read"), 0);
            for (check, before) in &checks {
                let after = store.auth(check).await.unwrap();
                assert_eq!(after.consumer_rev, before.consumer_rev + 1);
                assert_eq!(after.via, "user:dependency");
                assert_eq!(after.authorized_by, EDITOR);
                assert_ne!(after.dep_digests, before.dep_digests);
            }
            let resolved = store.resolve_check(&checks[0].0).await.unwrap();
            assert_eq!(resolved.synthetic.target, format!("{HOST}/after"));
            assert_eq!(
                resolved.synthetic.config["headers"][0]["value"],
                format!("Bearer {VALUE}")
            );
        },
    )
    .await;
}
