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

pub mod aggregator;
#[cfg(feature = "enterprise")]
pub mod api;
#[cfg(feature = "enterprise")]
pub mod arms;
pub mod carry;
#[cfg(feature = "enterprise")]
pub mod deploys;
#[cfg(feature = "enterprise")]
pub mod ingest;
#[cfg(feature = "enterprise")]
pub mod k8s_versions;
#[cfg(feature = "enterprise")]
pub mod merge;
pub mod metrics;
#[cfg(feature = "enterprise")]
pub mod processor;
#[cfg(feature = "enterprise")]
pub mod reads;
pub mod record_services;
#[cfg(feature = "enterprise")]
pub mod rum_drill;
#[cfg(feature = "enterprise")]
pub mod snapshot;
#[cfg(feature = "enterprise")]
pub mod verdicts;
#[cfg(feature = "enterprise")]
pub mod writer;

#[cfg(feature = "enterprise")]
pub mod purge;

// B-tree nodes stay at least about half full, so an entry takes up to twice its size in them.
const BTREE_SLACK: usize = 2;
