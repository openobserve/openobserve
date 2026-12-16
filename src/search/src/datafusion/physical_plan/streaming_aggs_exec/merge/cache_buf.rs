// Copyright 2025 OpenObserve Inc.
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

use std::{fmt::Debug, sync::Arc};

use arrow::array::RecordBatch;

/// Collects a window's states from every input partition until the last one finishes. The
/// partitions hold disjoint, fully merged groups, so concatenating them is the window's state.
pub(crate) struct CacheBuf {
    pub(crate) total_partition_num: usize,
    pub(crate) cached_partition_num: usize,
    pub(crate) data: Vec<Arc<RecordBatch>>,
}

impl CacheBuf {
    pub(crate) fn new(total_partition_num: usize, cached_partition_num: usize) -> Self {
        Self {
            total_partition_num,
            cached_partition_num,
            data: Vec::new(),
        }
    }

    pub(crate) fn append_data(&mut self, record_batch: Arc<RecordBatch>) {
        if record_batch.num_rows() > 0 {
            self.data.push(record_batch);
        }
    }

    pub(crate) fn check_and_add_partition(&mut self) -> bool {
        self.cached_partition_num += 1;
        self.cached_partition_num >= self.total_partition_num
    }

    pub(crate) fn take_data(&mut self) -> Vec<Arc<RecordBatch>> {
        std::mem::take(&mut self.data)
    }
}

impl Debug for CacheBuf {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "CacheBuf")
    }
}
