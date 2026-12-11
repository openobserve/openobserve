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

//! `SeaORM` Entity for org_secret_backends: one provider account secrets can point into.

use sea_orm::entity::prelude::*;

pub use super::org_secrets::Ciphertext;

#[derive(Clone, Debug, PartialEq, Eq, DeriveEntityModel)]
#[sea_orm(table_name = "org_secret_backends")]
pub struct Model {
    #[sea_orm(primary_key, auto_increment = false)]
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub provider: String,
    /// `static`, or `mapped` for an assumed AWS role.
    pub auth_mode: String,
    /// JSON object of non-secret provider settings, parsed in Rust.
    pub config: String,
    /// Org-DEK ciphertext of a static credential; empty otherwise.
    pub ciphertext: Ciphertext,
    /// Server-generated `sts:ExternalId` of a mapped AWS backend; empty otherwise. Never edited.
    pub external_id: String,
    pub created_by: String,
    pub updated_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
