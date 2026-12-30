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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import { queryClient } from "@/composables/query/queryClient";
import securityCases from "@/services/securityCases";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/securityCases", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityCases")>());
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonDisabled"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecurityCaseSettingsDialog from "./SecurityCaseSettingsDialog.vue";
import { DEFAULT_SLA_TARGETS } from "./SecurityCaseSettingsDialog.schema";

let wrapper: VueWrapper | null = null;

const mountDialog = async (props: Record<string, unknown> = {}) => {
  wrapper = mount(SecurityCaseSettingsDialog, {
    props: { open: true, ...props },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const input = (w: VueWrapper, test: string) => w.find(`[data-test="${test}"] input`);

const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};

const radio = (w: VueWrapper, value: string) =>
  w.find(`[data-test="security-case-settings-grouping-${value}"]`);

const serverError = (message: string) =>
  Object.assign(new Error(message), { response: { status: 400, data: { message } } });

const STORED = {
  auto_close_days: 0,
  auto_close_low_priority_days: 7,
  group_window_minutes: 120,
  quiet_after_hours: 24,
  overflow_cases_per_hour: 5,
  promote_after_evaluations: 8,
  promote_after_hours: 6,
};

beforeEach(() => {
  vi.mocked(securityCases.getSettings).mockResolvedValue(okResponse(STORED) as never);
  vi.mocked(securityCases.updateSettings).mockImplementation(
    async (_org, settings) => okResponse(settings) as never,
  );
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityCaseSettingsDialog", () => {
  it.each([
    {
      stored: STORED,
      shown: { overflow: "5", "promote-evaluations": "8", "promote-hours": "6" },
    },
    {
      stored: { auto_close_days: 0, group_window_minutes: 0 },
      shown: { quiet: "24", "auto-close": "7", "promote-evaluations": "5", "promote-hours": "2" },
    },
  ])(
    "shows the org's current settings, with the server's defaults for fields an older server omits",
    async ({ stored, shown }) => {
      vi.mocked(securityCases.getSettings).mockResolvedValue(okResponse(stored) as never);
      const w = await mountDialog();
      for (const [field, value] of Object.entries(shown)) {
        const typed = input(w, `security-case-settings-${field}`).element as HTMLInputElement;
        expect(typed.value, field).toBe(value);
      }
    },
  );

  it("saves the edited fields and sends every other stored field back unchanged", async () => {
    const w = await mountDialog();
    await input(w, "security-case-settings-quiet").setValue("48");
    await input(w, "security-case-settings-auto-close").setValue("0");
    await submit(w);
    await vi.waitFor(() => expect(w.emitted("update:open")?.at(-1)).toEqual([false]));
    expect(securityCases.updateSettings).toHaveBeenCalledWith(expect.any(String), {
      ...STORED,
      quiet_after_hours: 48,
      auto_close_low_priority_days: 0,
      default_grouping: null,
    });
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("saves the entity's own-case thresholds, 0 turning it off, and offers no roll-up toggle", async () => {
    const w = await mountDialog();
    expect(w.find('[role="switch"]').exists()).toBe(false);
    await input(w, "security-case-settings-promote-evaluations").setValue("0");
    await input(w, "security-case-settings-promote-hours").setValue("168");
    await submit(w);
    await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
    expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toEqual({
      ...STORED,
      promote_after_evaluations: 0,
      promote_after_hours: 168,
      default_grouping: null,
    });
  });

  it.each([
    { stored: "entity", shown: "entity" },
    { stored: "detection", shown: "detection" },
    { stored: null, shown: "automatic" },
    { stored: undefined, shown: "automatic" },
  ])("shows a stored grouping of $stored as $shown", async ({ stored, shown }) => {
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, default_grouping: stored }) as never,
    );
    const w = await mountDialog();
    expect(radio(w, shown).attributes("data-state")).toBe("checked");
  });

  it.each([
    { picked: "entity", saved: "entity" },
    { picked: "detection", saved: "detection" },
    { picked: "automatic", saved: null },
  ])("saves the org's grouping $picked as $saved", async ({ picked, saved }) => {
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, default_grouping: "entity" }) as never,
    );
    const w = await mountDialog();
    await radio(w, picked).trigger("click");
    await submit(w);
    await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
    expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toEqual({
      ...STORED,
      default_grouping: saved,
    });
  });

  it.each([
    { stored: 120, typed: ["24"], saved: 1440 },
    { stored: 90, typed: [], saved: 90 },
    { stored: 1440, typed: ["0"], saved: 0 },
    { stored: 90, typed: ["1", "2"], saved: 120 },
    { stored: 15, typed: ["0"], saved: 0 },
  ])(
    "shows the grouping window of $stored minutes in hours and saves $saved after $typed",
    async ({ stored, typed, saved }) => {
      vi.mocked(securityCases.getSettings).mockResolvedValue(
        okResponse({ ...STORED, group_window_minutes: stored }) as never,
      );
      const w = await mountDialog();
      const window = input(w, "security-case-settings-window");
      expect((window.element as HTMLInputElement).value).toBe(String(Math.round(stored / 60)));
      for (const value of typed) await window.setValue(value);
      await submit(w);
      await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
      expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toMatchObject({
        group_window_minutes: saved,
      });
    },
  );

  it.each([
    ["security-case-settings-quiet", "200"],
    ["security-case-settings-quiet", "0"],
    ["security-case-settings-auto-close", "0.5"],
    ["security-case-settings-auto-close", "91"],
    ["security-case-settings-auto-close", ""],
    ["security-case-settings-promote-evaluations", "101"],
    ["security-case-settings-promote-evaluations", ""],
    ["security-case-settings-promote-hours", "169"],
    ["security-case-settings-promote-hours", "-1"],
    ["security-case-settings-window", "721"],
    ["security-case-settings-window", ""],
  ])("refuses %s = %j instead of saving it", async (field, typed) => {
    const w = await mountDialog();
    await input(w, field).setValue(typed);
    await submit(w);
    await vi.waitFor(() => expect(w.find('[role="alert"]').exists()).toBe(true));
    expect(securityCases.updateSettings).not.toHaveBeenCalled();
  });

  it("shows the values as text, with no form, to someone who may only read them", async () => {
    const w = await mountDialog({ readOnly: true });
    expect(w.find("form").exists()).toBe(false);
    const text = w.find('[data-test="security-case-settings-read-only"]').text();
    expect(text).toContain("24");
    expect(text).toContain("Automatic");
    expect(text).toContain("2 hours");
    expect(text).toMatch(/\b8 [a-z].*\b6 [a-z]/);
  });

  it.each([
    { stored: 15, shown: "15 minutes" },
    { stored: 90, shown: "90 minutes" },
    { stored: 0, shown: "Off" },
  ])("reads a stored window of $stored minutes as $shown", async ({ stored, shown }) => {
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, group_window_minutes: stored }) as never,
    );
    const w = await mountDialog({ readOnly: true });
    const row = w.find('[data-test="security-case-settings-read-only"]').text();
    expect(row).toContain(shown);
  });

  it("forgets an edit when the form is recreated, so the stored window is kept", async () => {
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, group_window_minutes: 90 }) as never,
    );
    const w = await mountDialog();
    await input(w, "security-case-settings-window").setValue("3");
    await w.setProps({ readOnly: true });
    await flushPromises();
    expect(w.find("form").exists()).toBe(false);
    await w.setProps({ readOnly: false });
    await flushPromises();
    await submit(w);
    await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
    expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toMatchObject({
      group_window_minutes: 90,
    });
  });

  it("keeps a newer server value of every field the analyst did not change", async () => {
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, default_grouping: "entity" }) as never,
    );
    const w = await mountDialog();
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, default_grouping: "detection", promote_after_hours: 12 }) as never,
    );
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(securityCases.getSettings).toHaveBeenCalledTimes(2);
    await input(w, "security-case-settings-quiet").setValue("48");
    await submit(w);
    await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
    expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toMatchObject({
      quiet_after_hours: 48,
      default_grouping: "detection",
      promote_after_hours: 12,
    });
  });

  it("keeps the dialog open and shows the server's message when saving fails", async () => {
    vi.mocked(securityCases.updateSettings).mockRejectedValue(
      serverError("auto_close_days must be at most 365"),
    );
    const w = await mountDialog();
    await submit(w);
    await vi.waitFor(() =>
      expect(w.find('[data-test="security-case-settings-save-error"]').text()).toContain(
        "auto_close_days must be at most 365",
      ),
    );
    expect(w.emitted("update:open")).toBeUndefined();
  });

  it("reads a 15-minute resolve target as 15 min and saves a typed 0 over it", async () => {
    const sla_targets = { ...DEFAULT_SLA_TARGETS, p1: { ack_minutes: 5, resolve_minutes: 15 } };
    vi.mocked(securityCases.getSettings).mockResolvedValue(
      okResponse({ ...STORED, sla_targets }) as never,
    );
    const read = await mountDialog({ readOnly: true });
    expect(read.find('[data-test="security-case-settings-read-only"]').text()).toContain(
      "Acknowledge 5 min, resolve 15 min",
    );
    read.unmount();
    const w = await mountDialog();
    await input(w, "security-case-settings-sla-p1-resolve").setValue("0");
    await submit(w);
    await vi.waitFor(() => expect(securityCases.updateSettings).toHaveBeenCalled());
    expect(vi.mocked(securityCases.updateSettings).mock.calls[0][1]).toMatchObject({
      sla_targets: { p1: { ack_minutes: 5, resolve_minutes: 0 } },
    });
  });

  it("explains a failed load instead of showing a blank form", async () => {
    vi.mocked(securityCases.getSettings).mockRejectedValue(serverError("Security is not licensed"));
    const w = await mountDialog();
    expect(w.find('[data-test="security-case-settings-load-error"]').text()).toContain(
      "Security is not licensed",
    );
    expect(w.find("form").exists()).toBe(false);
  });
});
