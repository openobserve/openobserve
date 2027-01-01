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

//! Lets a query name the label `value`, which is stored as `exported_value`.

use config::meta::promql::{EXPORTED_VALUE_LABEL, VALUE_LABEL};
use promql_parser::{
    label::Labels,
    parser::{Expr, LabelModifier, VectorMatchCardinality, VectorSelector},
};

/// Resolves `value` in the selectors and in the grouping and matching clauses of `expr`.
pub fn alias_value_label(expr: &mut Expr) {
    match expr {
        Expr::VectorSelector(vs) => alias_matchers(vs),
        Expr::MatrixSelector(ms) => alias_matchers(&mut ms.vs),
        Expr::Subquery(sq) => alias_value_label(&mut sq.expr),
        Expr::Unary(unary) => alias_value_label(&mut unary.expr),
        Expr::Paren(paren) => alias_value_label(&mut paren.expr),
        Expr::Binary(binary) => {
            if let Some(modifier) = &mut binary.modifier {
                modifier.matching.iter_mut().for_each(alias_modifier);
                if let VectorMatchCardinality::ManyToOne(labels)
                | VectorMatchCardinality::OneToMany(labels) = &mut modifier.card
                {
                    alias_labels(labels);
                }
            }
            alias_value_label(&mut binary.lhs);
            alias_value_label(&mut binary.rhs);
        }
        Expr::Aggregate(agg) => {
            agg.modifier.iter_mut().for_each(alias_modifier);
            if let Some(param) = agg.param.as_deref_mut() {
                alias_value_label(param);
            }
            alias_value_label(&mut agg.expr);
        }
        Expr::Call(call) => call
            .args
            .args
            .iter_mut()
            .for_each(|arg| alias_value_label(arg)),
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) | Expr::Extension(_) => {}
    }
}

pub fn alias_matchers(selector: &mut VectorSelector) {
    let matchers = &mut selector.matchers;
    matchers
        .matchers
        .iter_mut()
        .chain(matchers.or_matchers.iter_mut().flatten())
        .filter(|matcher| matcher.name == VALUE_LABEL)
        .for_each(|matcher| matcher.name = EXPORTED_VALUE_LABEL.to_string());
}

fn alias_modifier(modifier: &mut LabelModifier) {
    match modifier {
        LabelModifier::Include(labels) | LabelModifier::Exclude(labels) => alias_labels(labels),
    }
}

// `value` stays listed: `label_replace` and `count_values` can make a label of that name
fn alias_labels(labels: &mut Labels) {
    let listed = |name: &str| labels.labels.iter().any(|label| label == name);
    if listed(VALUE_LABEL) && !listed(EXPORTED_VALUE_LABEL) {
        labels.labels.push(EXPORTED_VALUE_LABEL.to_string());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_value_names_the_stored_label() {
        for (query, expected) in [
            (r#"m{value="a"}"#, r#"m{exported_value="a"}"#),
            (
                r#"rate(m{value!="a" or value=~"b"}[5m])"#,
                r#"rate(m{exported_value!="a" or exported_value=~"b"}[5m])"#,
            ),
            (
                r#"topk by (value) (scalar(k{value="a"}), -(m))"#,
                r#"topk by (value, exported_value) (scalar(k{exported_value="a"}), -(m))"#,
            ),
            (
                "max_over_time(sum without (value) (m)[5m:1m])",
                "max_over_time(sum without (value, exported_value) (m)[5m:1m])",
            ),
            ("a * on (value) b", "a * on (value, exported_value) b"),
            (
                "a * ignoring (job) group_left (value) b",
                "a * ignoring (job) group_left (value, exported_value) b",
            ),
            (
                r#"sum by (job) (m{job="value"})"#,
                r#"sum by (job) (m{job="value"})"#,
            ),
        ] {
            let mut expr = crate::parse(query).unwrap();
            alias_value_label(&mut expr);
            assert_eq!(expr, crate::parse(expected).unwrap(), "{query}");
        }
    }
}
