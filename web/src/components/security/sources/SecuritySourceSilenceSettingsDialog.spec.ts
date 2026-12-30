// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securitySources from "@/services/securitySources";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securitySources", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securitySources")>());
});
vi.mock("@/services/alert_destination", () => ({ default: { list: vi.fn() } }));
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonDisabled"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecuritySourceSilenceSettingsDialog from "./SecuritySourceSilenceSettingsDialog.vue";

let wrapper: VueWrapper | null = null;

const mountDialog = async () => {
  wrapper = mount(SecuritySourceSilenceSettingsDialog, {
    props: { open: true, readOnly: true },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const byTest = (w: VueWrapper, test: string) => w.find(`[data-test="${test}"]`);

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecuritySourceSilenceSettingsDialog", () => {
  it("says monitoring is off, and that kept destinations get nothing until it is on", async () => {
    vi.mocked(securitySources.silenceSettings).mockResolvedValue(
      okResponse({ enabled: false, destinations: ["ops"], settle_minutes: 15 }) as never,
    );
    const w = await mountDialog();
    const text = byTest(w, "security-source-silence-read-only").text();
    expect(text).toContain("Silence alerts are off.");
    expect(text).not.toBe("Silence alerts go to ops.");
  });

  it("explains a failed read with a retry instead of spinning", async () => {
    vi.mocked(securitySources.silenceSettings).mockRejectedValueOnce(new Error("503"));
    const w = await mountDialog();
    expect(w.findComponent({ name: "OSpinner" }).exists()).toBe(false);
    expect(byTest(w, "security-source-silence-settings-load-error").exists()).toBe(true);
    vi.mocked(securitySources.silenceSettings).mockResolvedValue(
      okResponse({ enabled: true, destinations: ["ops"], settle_minutes: 15 }) as never,
    );
    await byTest(w, "security-source-silence-settings-retry").trigger("click");
    await flushPromises();
    expect(byTest(w, "security-source-silence-read-only").text()).toContain(
      "Silence alerts go to ops.",
    );
  });
});
