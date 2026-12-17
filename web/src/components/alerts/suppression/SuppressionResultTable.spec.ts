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

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import SuppressionResultTable from "./SuppressionResultTable.vue";
import { HISTORY_RECORD, TEST_RECORD } from "./suppressionTestKit";

const mountTable = (props: Record<string, unknown>) =>
  mount(SuppressionResultTable, {
    props,
    global: { plugins: [i18n, store], provide: { store } },
  });
const sel = (name: string) => `[data-test="alert-suppression-result-${name}"]`;

describe("SuppressionResultTable", () => {
  it("a test reads each part, the referenced alert's last run, and the verdict", () => {
    const w = mountTable({
      record: TEST_RECORD,
      mode: "test",
      stream: "deployments",
      windowText: "15 minutes",
    });
    expect(w.find(sel("condition-0")).text()).toContain("False");
    expect(w.find(sel("condition-0")).text()).toContain("upstream_down is firing");
    expect(w.find(sel("condition-0")).text()).toMatch(/Last run Normal at \d\d:\d\d/);
    expect(w.find(sel("query")).text()).toContain("True");
    expect(w.find(sel("query")).text()).toContain("Query returned 2+ rows");
    expect(w.find(sel("query")).text()).toContain("Last 15 minutes");
    expect(w.find(sel("verdict")).text()).toContain("Would suppress");
  });

  it("a recorded run says the query was skipped and how the rule matched", () => {
    const w = mountTable({ record: HISTORY_RECORD, mode: "history", stream: "deployments" });
    expect(w.find(sel("condition-0")).text()).toContain("True");
    expect(w.find(sel("query")).text()).toContain("Not run");
    expect(w.find(sel("query")).text()).toContain("Query on deployments");
    expect(w.find(sel("query")).text()).toContain("Skipped: a condition was already true");
    expect(w.find(sel("verdict")).text()).toContain("Suppressed");
    expect(w.find(sel("verdict")).text()).toContain("Match any · either is true");
  });

  it("a test reports an errored condition in words and still reports the query", () => {
    const record = {
      ...TEST_RECORD,
      verdict: false,
      conditions: [
        {
          fn: "any_alert_firing_in_folder",
          args: { folder_id: "gone" },
          negate: false,
          label: null,
          result: null,
          detail: "ReferenceNotFound: folder gone does not exist",
          error: {
            code: "ReferenceNotFound",
            message: "ReferenceNotFound: folder gone does not exist",
          },
        },
      ],
      query: { ran: true, rows: "0" as const },
      error: {
        code: "ReferenceNotFound",
        message: "ReferenceNotFound: folder gone does not exist",
      },
    };
    const w = mountTable({ record, mode: "test" });
    expect(w.find(sel("condition-0")).text()).toContain("Error");
    expect(w.find(sel("condition-0")).text()).toContain("any alert in gone is firing");
    expect(w.find(sel("condition-0-detail")).text()).toBe(
      "This folder no longer exists. Pick another folder or remove this condition.",
    );
    expect(w.find(sel("condition-0-detail")).classes()).toContain("text-input-error-text");
    expect(w.find(sel("query")).text()).toContain("Query returned 0 rows");
    expect(w.find(sel("verdict")).text()).toContain("Notifies: a failed check never suppresses.");
  });

  it("a test whose query failed marks the query row", () => {
    const record = {
      ...TEST_RECORD,
      verdict: false,
      query: {
        ran: true,
        rows: null,
        error: {
          code: "InvalidQuery",
          message: 'Stream "deploys" not found in schema, skipping alert evaluation',
        },
      },
      error: {
        code: "InvalidQuery",
        message: 'Stream "deploys" not found in schema, skipping alert evaluation',
      },
    };
    const w = mountTable({ record, mode: "test", hasQuery: true });
    expect(w.find(sel("query")).text()).toContain("Error");
    expect(w.find(sel("query-detail")).text()).toBe(
      "Stream deploys not found in this organization.",
    );
    expect(w.find(sel("verdict")).text()).toContain("Notifies: a failed check never suppresses.");
  });

  it("a run record reads the referenced alert's last run like a test", () => {
    const record = {
      ...HISTORY_RECORD,
      conditions: [
        {
          ...HISTORY_RECORD.conditions[0],
          detail: "firing",
          last_outcome: "firing",
          last_run_at: 1_765_968_600_000_000,
        },
      ],
    };
    const w = mountTable({ record, mode: "history" });
    expect(w.find(sel("condition-0")).text()).toMatch(/Last run Firing at \d\d:\d\d/);
  });

  it("a folder row counts the members the caller cannot view", () => {
    const record = {
      ...TEST_RECORD,
      conditions: [
        {
          fn: "any_alert_firing_in_folder",
          args: { folder_id: "platform" },
          negate: false,
          label: "platform",
          result: true,
          detail: "3 of 5 alerts firing: a, 2 you cannot view",
        },
      ],
    };
    const w = mountTable({ record, mode: "test" });
    expect(w.find(sel("condition-0-detail")).text()).toBe(
      "3 of 5 alerts firing: a, 2 you cannot view",
    );
  });

  it("an alert its own rule held back reads as suppressed and false", () => {
    const record = {
      ...TEST_RECORD,
      conditions: [
        {
          ...TEST_RECORD.conditions[0],
          result: false,
          detail: "suppressed",
          last_outcome: "suppressed",
        },
      ],
    };
    const w = mountTable({ record, mode: "test" });
    expect(w.find(sel("condition-0")).text()).toContain("False");
    expect(w.find(sel("condition-0-detail")).text()).toMatch(/Last run Suppressed at \d\d:\d\d/);
  });

  it("a run record without match still names how the parts combined", () => {
    const { match: _m, ...record } = HISTORY_RECORD;
    const w = mountTable({ record, mode: "history", stream: "deployments" });
    expect(w.find(sel("verdict")).text()).toContain("either is true");
    expect(w.find(sel("verdict")).text()).not.toContain("Match");
  });

  it("a test that is false says the alert would notify", () => {
    const record = { ...TEST_RECORD, verdict: false, query: { ran: true, rows: "0" as const } };
    const w = mountTable({ record, mode: "test" });
    expect(w.find(sel("verdict")).text()).toContain("Would notify");
    expect(w.find(sel("verdict")).text()).toContain("Notifies: the rule is not true right now.");
  });
});
