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

#![cfg(feature = "enterprise")]

use common::infra::config::ORG_USERS;
use config::{
    DEFAULT_ORG,
    meta::{stream::StreamType, user::UserRole},
};
use infra::table::org_users::OrgUserRecord;
use openobserve_core::authz::{
    StreamAccessChecker,
    unredact::{UnredactChecker, refuse_unredacting},
};

const ORG: &str = "unredact_org";
const ROOT: &str = "root@unredact.test";
const EDITOR: &str = "editor@unredact.test";

fn stream(stream_type: StreamType) -> Vec<(StreamType, String)> {
    vec![(stream_type, "app".to_string())]
}

async fn refused(user: &str, stream_type: StreamType) -> bool {
    refuse_unredacting(&UnredactChecker, ORG, user, &stream(stream_type))
        .await
        .is_err()
}

#[tokio::test]
async fn the_real_checker_lets_only_root_through_unless_openfga_grants() {
    ORG_USERS.insert(
        format!("{DEFAULT_ORG}/{ROOT}"),
        OrgUserRecord {
            email: ROOT.to_string(),
            org_id: DEFAULT_ORG.to_string(),
            role: UserRole::Root,
            token: String::new(),
            rum_token: None,
            created_at: 0,
            allow_static_token: true,
        },
    );
    assert!(UnredactChecker.enforces_rbac().await);
    assert!(!UnredactChecker.is_root_or_admin(ORG, EDITOR).await);
    assert!(!o2_openfga::config::get_config().enabled);
    assert!(refused(EDITOR, StreamType::Logs).await);
    assert!(!refused(ROOT, StreamType::Logs).await);

    // SAFETY: this binary holds only this test, so no other thread reads the environment
    unsafe {
        std::env::set_var("O2_OPENFGA_ENABLED", "true");
        std::env::set_var("O2_OPENFGA_BASE_URL", "http://127.0.0.1:1/stores");
    }
    o2_openfga::config::refresh_config().unwrap();
    assert!(o2_openfga::config::get_config().enabled);
    assert!(refused(EDITOR, StreamType::Traces).await);
    assert!(!refused(ROOT, StreamType::Traces).await);

    // The editor is in no cache and the meta store has no user tables, so the lookup fails.
    std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
    infra::db::create_table().await.unwrap();
    assert!(refused(EDITOR, StreamType::Logs).await);
}
