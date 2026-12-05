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

use std::ops::ControlFlow;

use sqlparser::ast::{Query, SetExpr, Visit, Visitor};

pub(crate) fn has_union(query: &Query) -> bool {
    let mut visitor = UnionVisitor::new();
    let _ = query.visit(&mut visitor);
    visitor.has_union
}

struct UnionVisitor {
    pub has_union: bool,
}

impl UnionVisitor {
    fn new() -> Self {
        Self { has_union: false }
    }
}

impl Visitor for UnionVisitor {
    type Break = ();

    fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<Self::Break> {
        if let SetExpr::SetOperation { .. } = *query.body {
            self.has_union = true;
            return ControlFlow::Break(());
        }
        ControlFlow::Continue(())
    }
}
