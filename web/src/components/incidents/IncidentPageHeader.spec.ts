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

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import type { Incident } from "@/services/incidents";
import { gt } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import IncidentPageHeader from "./IncidentPageHeader.vue";

vi.mock("@/utils/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/clipboard")>()),
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));

const now = 1_700_000_000_000;
const at = now * 1_000;
const incident: Incident = {
  id: "incident-1",
  org_id: "test-org",
  title: "Checkout errors",
  status: "open",
  phase: "open",
  severity: "P2",
  first_alert_at: at - 60_000_000,
  last_alert_at: at,
  created_at: at,
  updated_at: at,
  alert_count: 1,
  rca: null,
};

async function mountHeader(fields: Partial<Incident> = {}) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents", name: "incidentList", component: { render: () => null } }],
  });
  await router.push("/incidents");
  return mount(IncidentPageHeader, {
    props: {
      incident: { ...incident, ...fields },
      now,
      timezone: "UTC",
      back: { name: "incidentList" },
    },
    global: {
      plugins: [router],
      stubs: {
        ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
        ODropdownItem: {
          emits: ["select"],
          template: "<button type='button' @click=\"$emit('select')\"><slot /></button>",
        },
      },
    },
  });
}

describe("IncidentPageHeader", () => {
  const phaseCases: [Partial<Incident>, string, string][] = [
    [{}, "Open", "error"],
    [{ fix_applied_at: at }, "Open", "error"],
    [{ fix_attempt_id: "attempt-1", recovery_due_at: at - 1 }, "Open · Fix applied", "blue"],
    [{ fix_attempt_id: "attempt-1", not_recovering_at: at }, "Open · Not recovering", "error"],
    [{ not_recovering_at: at }, "Open · Not recovering", "error"],
    [{ fix_attempt_id: "attempt-1", not_recovering_at: at, mitigated_at: at }, "Open", "error"],
    [
      { phase: "mitigated", fix_attempt_id: "attempt-1", not_recovering_at: at },
      "Mitigated",
      "blue",
    ],
  ];

  it.each(phaseCases)("derives the phase pill for %j", async (fields, label, tone) => {
    const wrapper = await mountHeader(fields);
    const pill = wrapper.get('[data-test="incident-phase"]');
    expect(pill.text()).toBe(label);
    expect(pill.classes()).toContain(`text-badge-${tone}-soft-text`);
    wrapper.unmount();
  });

  it("omits the stored cause line from the header", async () => {
    const causeLine = "Pool exhausted after deploy";
    const wrapper = await mountHeader({ cause_line: causeLine });
    expect(wrapper.text()).not.toContain(causeLine);
    wrapper.unmount();
  });

  const durationCases: [Partial<Incident>, string][] = [
    [{ impact_start_at: at - 479_000_000 }, "Impact 7m"],
    [{ impact_start_at: at - 59_000_000 }, "Impact 0m"],
    [
      {
        phase: "mitigated",
        impact_start_at: at - 1_600_000_000,
        impact_end_at: at - 20_000_000,
      },
      "Impact 26m · ended 22:13",
    ],
    [{ phase: "resolved", impact_start_at: at - 2_279_000_000, impact_end_at: at }, "Lasted 37m"],
    [{ phase: "resolved", impact_start_at: at - 3_959_000_000, impact_end_at: at }, "Lasted 1h 5m"],
  ];

  it.each(durationCases)("shows whole elapsed units for %j", async (fields, text) => {
    const wrapper = await mountHeader(fields);
    try {
      expect(wrapper.text()).toContain(text);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["1m", "2m"])("renders a stale age of %s and offers Retry", async (age) => {
    const wrapper = await mountHeader();
    try {
      await wrapper.setProps({ staleAge: age });
      const status = wrapper.get('[data-test="incident-status-line"]');
      expect(status.text()).toContain(`Not updated for ${age}`);
      const retry = status.get("button");
      expect(retry.text()).toBe("Retry");
      await retry.trigger("click");
      expect(wrapper.emitted("retry")).toHaveLength(1);
    } finally {
      wrapper.unmount();
    }
  });

  it("passes the incident URL and ID to the shared clipboard helper", async () => {
    const wrapper = await mountHeader();
    const messages = {
      successMessage: gt("common.copySuccess"),
      errorMessage: gt("alerts.incidents.v2.copyFailed"),
    };
    try {
      for (const label of ["Copy link", "Copy ID"]) {
        const button = wrapper.findAll("button").find((item) => item.text() === label);
        if (!button) throw new Error(`Missing '${label}' action`);
        await button.trigger("click");
      }
      expect(copyToClipboard).toHaveBeenCalledTimes(2);
      expect(copyToClipboard).toHaveBeenNthCalledWith(
        1,
        window.location.href,
        expect.any(Function),
        messages,
      );
      expect(copyToClipboard).toHaveBeenNthCalledWith(
        2,
        incident.id,
        expect.any(Function),
        messages,
      );
    } finally {
      wrapper.unmount();
    }
  });
});
