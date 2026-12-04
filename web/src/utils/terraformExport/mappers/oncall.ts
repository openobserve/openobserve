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

import { HclBody, jsonencode, type HclValue } from "../hcl";
import {
  bool,
  clock,
  goDuration,
  jsonValue,
  num,
  refOr,
  refsOrNames,
  rfc3339,
  str,
  strings,
  type MapContext,
} from "./shared";

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const MICROS_PER_SECOND = 1_000_000;
const L0_DEFAULTS = {
  allow_downgrade: true,
  allow_promotion: true,
  allow_suppress: false,
  max_promotion_steps: 2,
  triage_budget_seconds: 90,
};
const L0_MODE_DEFAULTS: Record<string, string> = {
  p1: "parallel",
  p2: "gate",
  p3: "gate",
  p4: "only",
};

export function mapOncallTeam(row: any): HclBody {
  return new HclBody()
    .attr("name", str(row.name))
    .attr("description", str(row.description))
    .attr("timezone", str(row.timezone), "UTC");
}

function shiftRule(body: HclBody, rule: any) {
  body
    .attr("name", str(rule.name), "Base")
    .attr("members", strings(rule.members))
    .attr("shift_length", goDuration(rule.shift_micros))
    .attr("anchor", rfc3339(rule.anchor_micros))
    .attr("priority", num(rule.priority), 0)
    .attr("starts_at", rfc3339(rule.starts_at))
    .attr("ends_at", rfc3339(rule.ends_at));
  for (const w of Array.isArray(rule.restrictions) ? rule.restrictions : [])
    body.block("restriction", (b) =>
      b
        .attr("start_time", clock(w.start_minute))
        .attr("end_time", clock(w.end_minute))
        .attr(
          "days",
          (Array.isArray(w.days) ? w.days : []).map((d: number) => WEEKDAYS[d]).filter(Boolean),
        ),
    );
}

export function mapOncallSchedule(row: any, ctx: MapContext): HclBody {
  const schedule = row.schedule ?? row;
  const body = new HclBody()
    .attr("team_id", refOr(ctx, "oncall_team", row.team_id, "id"))
    .attr("timezone", str(schedule.timezone));
  for (const rotation of Array.isArray(schedule.rotations) ? schedule.rotations : [])
    body.block("rotation", (b) => {
      b.attr("id", str(rotation.id)).attr("name", str(rotation.name));
      for (const rule of Array.isArray(rotation.shift_rules) ? rotation.shift_rules : [])
        b.block("shift_rule", (r) => shiftRule(r, rule));
    });
  return body;
}

function policyStep(body: HclBody, step: any) {
  const targets: any[] = Array.isArray(step.targets) ? step.targets : [];
  const rotations = targets.filter((t) => t.kind === "rotation");
  body
    .attr("after_seconds", Math.floor((num(step.after_micros) ?? 0) / MICROS_PER_SECOND))
    .attr(
      "rotation_ids",
      strings(rotations.filter((t) => t.mode !== "all").map((t) => t.rotation_id)),
    )
    .attr(
      "everyone_in_rotation_ids",
      strings(rotations.filter((t) => t.mode === "all").map((t) => t.rotation_id)),
    )
    .attr("user_emails", strings(targets.filter((t) => t.kind === "user").map((t) => t.email)))
    .attr(
      "whole_team",
      targets.some((t) => t.kind === "whole_team"),
      false,
    );
}

/** The `l0` object with only the fields that differ from the server's defaults; undefined when none do. */
function l0Settings(l0: any): Record<string, HclValue> | undefined {
  if (!l0) return undefined;
  const out: Record<string, HclValue> = {};
  for (const [key, fallback] of Object.entries(L0_DEFAULTS))
    if (l0[key] !== undefined && l0[key] !== fallback) out[key] = l0[key];
  const mode: Record<string, HclValue> = {};
  for (const [key, fallback] of Object.entries(L0_MODE_DEFAULTS))
    if (typeof l0.mode?.[key] === "string" && l0.mode[key] !== fallback) mode[key] = l0.mode[key];
  if (Object.keys(mode).length) out.mode = mode;
  return Object.keys(out).length ? out : undefined;
}

export function mapOncallEscalationPolicy(row: any, ctx: MapContext): HclBody {
  const policy = row.policy ?? row;
  const body = new HclBody()
    .attr("team_id", refOr(ctx, "oncall_team", row.team_id, "id"))
    .attr("destinations", refsOrNames(ctx, "alert_destination", policy.destinations))
    .attr("l0", l0Settings(policy.l0));
  const rungs = (Array.isArray(policy.rungs) ? [...policy.rungs] : []).sort(
    (a: any, b: any) => (a.priority ?? 0) - (b.priority ?? 0),
  );
  for (const rung of rungs)
    body.block("rung", (b) => {
      b.attr("priority", num(rung.priority)).attr("channels", strings(rung.channels));
      for (const step of Array.isArray(rung.steps) ? rung.steps : [])
        b.block("step", (s) => policyStep(s, step));
    });
  return body;
}

export function mapIncidentIntegration(row: any, ctx: MapContext): HclBody {
  const config = jsonValue(row.config);
  const hasConfig = config && typeof config === "object" && Object.keys(config).length > 0;
  return new HclBody()
    .attr("name", str(row.name))
    .attr("source_type", str(row.source_type), "auto")
    .attr("enabled", bool(row.enabled), true)
    .attr("config", hasConfig ? jsonencode(config) : undefined)
    .attr("destinations", refsOrNames(ctx, "alert_destination", row.destinations));
}
