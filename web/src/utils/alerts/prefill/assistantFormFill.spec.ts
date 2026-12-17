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

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import config from "@/aws-exports";
import { defaultAlertValue, seedFormFromPrefill } from "@/composables/useAlertForm";
import { buildPrefillFromAssistant, type AlertProposal } from "./fromAssistant";

const proposal = {
  name: "nginx_realtime",
  stream_type: "logs",
  stream_name: "nginx",
  is_real_time: true,
  pending_period_sec: 300,
  query_condition: { type: "custom", conditions: { conditions: [] } },
  trigger_condition: {},
} as unknown as AlertProposal;

describe("an assistant proposal in the alert form", () => {
  // The assistant is an enterprise source; an OSS build reads none of its settings.
  const build = config.isEnterprise;
  beforeAll(() => {
    config.isEnterprise = "true";
  });
  afterAll(() => {
    config.isEnterprise = build;
  });

  const seeded = (over: Record<string, unknown>) =>
    seedFrom({ ...proposal, is_real_time: false, ...over } as unknown as AlertProposal);
  const seedFrom = (from: AlertProposal) => {
    const data = defaultAlertValue();
    seedFormFromPrefill(data, buildPrefillFromAssistant(from, "p"), { sql: "", floorMinutes: 1 });
    return data;
  };

  it("opens in the form with every setting the proposal had", () => {
    const settings = {
      priority: 2,
      tags: ["team:a"],
      template: "tpl",
      row_template: "{host}",
      row_template_type: "Json",
      runbook_url: "https://example.com/runbook",
      oncall_team: "ops",
      keep_firing_for: 120,
      notify_on_recovery: true,
      creates_incident: true,
      incident_title_template: "down",
      suppress_repeats: true,
      recovery_destinations: ["r"],
      warning_destinations: ["w"],
      workflows: ["wf"],
    };
    const trigger = {
      period: 60,
      frequency_type: "cron",
      cron: "0 0 9 * * *",
      timezone: "Europe/Berlin",
      threshold: 5,
      operator: ">=",
      warning_threshold: 2,
      silence: 30,
    };
    const data = seeded({
      ...settings,
      context_attributes: { env: "prod" },
      trigger_condition: trigger,
    });
    expect(data).toMatchObject({ ...settings, trigger_condition: trigger, pending_period_sec: 5 });
    expect(data.context_attributes).toMatchObject([{ key: "env", value: "prod" }]);
  });

  it("keeps a PromQL proposal one alert unless it asked for one per series", () => {
    const promql = (more: object) =>
      seeded({
        stream_type: "metrics",
        query_condition: {
          type: "promql",
          promql: "sum by (host) (rate(m[5m]))",
          promql_condition: { column: "value", operator: ">", value: 5 },
          ...more,
        },
        trigger_condition: { period: 5, threshold: 1, operator: ">=" },
      }).query_condition;
    expect(promql({}).promql_multi_alert).toBe(false);
    expect(promql({ promql_multi_alert: true }).promql_multi_alert).toBe(true);
  });

  it("adds no limit to a rule expression, which has its own", () => {
    const { query_condition } = seeded({
      stream_type: "metrics",
      query_condition: { type: "promql", promql: "up == 0", promql_rule_mode: true },
      trigger_condition: { period: 5 },
    });
    expect(query_condition).toMatchObject({ promql_rule_mode: true, promql_condition: null });
  });
});
