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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { Incident } from "@/services/incidents";
import shortURL from "@/services/short_url";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { gt, raw } from "@/types/i18n";
import { copyPendingText, copyToClipboard } from "@/utils/clipboard";
import { evaluate } from "@/utils/incidents/respondRules";
import type { RespondInput } from "@/utils/incidents/respondRules.types";
import IncidentPageHeader from "./IncidentPageHeader.vue";

vi.mock("@/utils/clipboard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/clipboard")>()),
  copyPendingText: vi.fn(async (value: Promise<string>) => {
    await value;
    return true;
  }),
  copyToClipboard: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(),
}));
vi.mock("@/services/short_url", () => ({ default: { create: vi.fn() } }));

beforeEach(() => {
  vi.clearAllMocks();
});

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

async function mountHeader(fields: Partial<Incident> = {}, attachTo?: HTMLElement) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents", name: "incidentList", component: { render: () => null } }],
  });
  await router.push("/incidents");
  return mount(IncidentPageHeader, {
    attachTo,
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

function respond(state: Partial<RespondInput["incident"]>, stale = false) {
  return evaluate({
    incident: { phase: "open", createdAt: at, fixApplied: "attempt-1", ...state },
    viewer: { role: "other", width: "desktop" },
    overrides: {},
    stale,
    now: at,
  });
}

describe("IncidentPageHeader", () => {
  const phaseCases: [Partial<Incident>, string, string][] = [
    [{}, "Open", "error"],
    [{ fix_applied_at: at }, "Open", "error"],
    [{ fix_attempt_id: "attempt-1", recovery_due_at: at - 1 }, "Open · Fix applied", "blue"],
    [{ fix_attempt_id: "attempt-1", not_recovering_at: at }, "Open · Not recovering", "error"],
    [{ not_recovering_at: at }, "Open", "error"],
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

  it("uses a compact phone title row and reserves space only for visible status", async () => {
    const wrapper = await mountHeader({ number: 2490 });
    try {
      await wrapper.setProps({ phone: true, updatedAt: now, timezone: "Asia/Kolkata" });

      const header = wrapper.get("header");
      expect(header.classes()).toContain("flex-nowrap");
      expect(header.get("h1").classes()).toContain("truncate");
      expect(header.get("h1").text()).toBe("INC-2490");
      expect(header.find('a[aria-label="Back to incidents"]').exists()).toBe(true);
      expect(header.find('button[aria-label="More actions"]').exists()).toBe(true);

      const meta = wrapper.get('[data-test="incident-phone-meta"]');
      const phase = meta.get('[data-test="incident-phase"]');
      const freshness = meta.get('[data-test="incident-freshness"]');
      expect(phase.element.parentElement?.textContent).toMatch(/P2\s*Open/);
      expect(freshness.element.parentElement).toBe(meta.element);
      expect(freshness.text()).toBe("Updated 03:43 IST");
      expect(wrapper.find('[data-test="incident-status-line"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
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

  it.each([
    [{ relapsedAt: at }, "Relapsed 22:13 · back to Open"],
    [{ notRecoveringAt: at }, "Not recovering since 22:13"],
  ] as const)("keeps urgent status visible beside an ownership refusal", async (state, text) => {
    const wrapper = await mountHeader({ fix_attempt_id: "attempt-1" });
    try {
      await wrapper.setProps({
        ownershipNotice: raw("Who can act: Priya"),
        respondLayout: respond(state),
      });
      const line = wrapper.get('[data-test="incident-status-line"]');
      const notice = line.get('[data-test="incident-ownership-notice"]');
      expect(line.text()).toContain(text);
      expect(notice.text()).toBe("Who can act: Priya");
      expect(wrapper.get('[aria-live="assertive"]').text()).toBe(text);
    } finally {
      wrapper.unmount();
    }
  });

  it("moves stale to freshness during urgent states and announces each change once", async () => {
    const wrapper = await mountHeader({ fix_attempt_id: "attempt-1" });
    const status = wrapper.get('[data-test="incident-status-line"]');
    const polite = wrapper.get('[role="status"]');
    const assertive = wrapper.get('[aria-live="assertive"]');
    try {
      await wrapper.setProps({
        staleAge: "1m",
        respondLayout: respond({ notRecoveringAt: at }, true),
      });
      expect(status.text()).toBe("Not recovering since 22:13");
      expect(status.attributes("aria-live")).toBeUndefined();
      const fresh = wrapper.get('[data-test="incident-freshness"]');
      expect(fresh.classes()).toContain("text-badge-warning-soft-text");
      expect(fresh.text()).toMatch(/Not updated for 1m ·\s*Retry/);
      expect(assertive.text()).toBe("Not recovering since 22:13");
      expect(polite.text()).toBe("Not updated for 1m · Retry");

      await wrapper.setProps({ staleAge: "2m", respondLayout: respond({ relapsedAt: at }, true) });
      expect(assertive.text()).toBe("Relapsed 22:13 · back to Open");
      expect(polite.text()).toBe("");
      expect(fresh.text()).toContain("Not updated for 2m");
      await fresh.get("button").trigger("click");
      expect(wrapper.emitted("retry")).toHaveLength(1);
    } finally {
      wrapper.unmount();
    }
  });

  it.each(["relapsedAt", "notRecoveringAt"] as const)(
    "keeps Retry focused without scrolling when %s moves stale to freshness",
    async (field) => {
      const wrapper = await mountHeader({ fix_attempt_id: "attempt-1" }, document.body);
      try {
        await wrapper.setProps({ staleAge: "1m", respondLayout: respond({}, true) });
        const old = wrapper.get<HTMLButtonElement>('[data-test="incident-status-line"] button');
        old.element.focus();
        expect(document.activeElement).toBe(old.element);
        const focus = vi.spyOn(HTMLElement.prototype, "focus");
        try {
          await wrapper.setProps({ respondLayout: respond({ [field]: at }, true) });
          await nextTick();
          const retry = wrapper.get('[data-test="incident-freshness"] button');
          expect(document.activeElement).toBe(retry.element);
          expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
        } finally {
          focus.mockRestore();
        }
      } finally {
        wrapper.unmount();
      }
    },
  );

  it("announces no data once even when stale and urgent messages take the status line", async () => {
    const wrapper = await mountHeader({ fix_attempt_id: "attempt-1" });
    try {
      const polite = wrapper.get('[role="status"]');
      const noData = { recovery: "nodata" } as const;
      await wrapper.setProps({
        respondLayout: respond(noData),
        canEditRecovery: true,
        recoveryRunNowHref: "/logs",
      });
      expect(polite.text()).toBe("Data incomplete · Run for now · Edit condition");

      await wrapper.setProps({ staleAge: "1m", respondLayout: respond(noData, true) });
      expect(polite.text()).toBe("Not updated for 1m · Retry");
      await wrapper.setProps({ respondLayout: respond({ ...noData, notRecoveringAt: at }, true) });
      expect(wrapper.get('[aria-live="assertive"]').text()).toBe("Not recovering since 22:13");
      expect(polite.text()).toBe("");

      await wrapper.setProps({ staleAge: undefined, respondLayout: respond(noData) });
      expect(polite.text()).not.toContain("Data incomplete");
      await wrapper.setProps({ respondLayout: respond({}) });
      await wrapper.setProps({ respondLayout: respond(noData) });
      expect(polite.text()).toBe("Data incomplete · Run for now · Edit condition");
    } finally {
      wrapper.unmount();
    }
  });

  it("keys urgent announcements by raw event time instead of the rendered clock", async () => {
    const wrapper = await mountHeader({ fix_attempt_id: "attempt-1" });
    try {
      const assertive = wrapper.get('[aria-live="assertive"]');
      await wrapper.setProps({ respondLayout: respond({ relapsedAt: at }) });
      const first = assertive.element.firstElementChild;
      expect(first).not.toBeNull();
      await wrapper.setProps({ timezone: "Asia/Kolkata" });
      expect(assertive.element.firstElementChild).toBe(first);
      expect(assertive.text()).toBe("Relapsed 22:13 · back to Open");
      await wrapper.setProps({
        timezone: "UTC",
        respondLayout: respond({ relapsedAt: at + 1_000 }),
      });
      expect(assertive.text()).toBe("Relapsed 22:13 · back to Open");
      expect(assertive.element.firstElementChild).not.toBe(first);
    } finally {
      wrapper.unmount();
    }
  });

  it("announces each findings identity at the same count and identifies keyboard Show", async () => {
    const wrapper = await mountHeader();
    try {
      await wrapper.setProps({ pendingCount: 2, pendingIdentity: "first" });
      const slot = wrapper.get('[data-test="incident-findings"]');
      const polite = wrapper.get('[role="status"]');
      const first = polite.element.firstElementChild;
      expect(first).not.toBeNull();
      expect(slot.text()).toMatch(/2 new findings ·\s*Show/);
      expect(polite.text()).toBe("2 new findings · Show");

      await wrapper.setProps({ now: now + 1 });
      expect(polite.element.firstElementChild).toBe(first);
      await wrapper.setProps({ pendingIdentity: "replacement" });
      expect(polite.text()).toBe("2 new findings · Show");
      expect(polite.element.firstElementChild).not.toBe(first);
      expect(wrapper.get('[aria-live="assertive"]').text()).toBe("");

      const button = slot.get("button").element;
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      expect(wrapper.emitted("show-findings")).toEqual([[true], [false]]);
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

  it("offers Share after Copy link and copies the short URL for the current view", async () => {
    const shortUrl = "https://o2.example/short/abc";
    vi.mocked(shortURL.create).mockResolvedValueOnce(axiosReply({ short_url: shortUrl }));
    const wrapper = await mountHeader();
    const originalUrl = window.location.href;
    try {
      window.history.replaceState(null, "", "/incidents/incident-1?view=investigate&ev=e3");
      const buttons = wrapper.findAll("button");
      const copyIndex = buttons.findIndex((button) => button.text() === "Copy link");
      expect(copyIndex).toBeGreaterThanOrEqual(0);
      const share = buttons[copyIndex + 1];
      expect(share.text()).toBe("Share");
      await share.trigger("click");
      await flushPromises();

      expect(shortURL.create).toHaveBeenCalledWith(incident.org_id, window.location.href);
      expect(copyPendingText).toHaveBeenCalledOnce();
      await expect(vi.mocked(copyPendingText).mock.calls[0][0]).resolves.toBe(shortUrl);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    } finally {
      window.history.replaceState(null, "", originalUrl);
      wrapper.unmount();
    }
  });

  it("shows an error if the short URL request fails", async () => {
    vi.mocked(shortURL.create).mockRejectedValueOnce(new Error("Short URL unavailable"));
    const wrapper = await mountHeader();
    try {
      const share = wrapper.findAll("button").find((button) => button.text() === "Share");
      if (!share) throw new Error("Missing Share action");
      await share.trigger("click");
      await flushPromises();

      expect(toast).toHaveBeenCalledOnce();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
      expect(copyToClipboard).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });
});
