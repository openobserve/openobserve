// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityCases from "@/services/securityCases";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securityCases", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityCases")>());
});
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonDisabled"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecurityTeamsDialog from "./SecurityTeamsDialog.vue";

let wrapper: VueWrapper | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityTeamsDialog", () => {
  it("explains a failed team read with a retry instead of spinning", async () => {
    vi.mocked(securityCases.listTeams).mockRejectedValueOnce(new Error("503"));
    wrapper = mount(SecurityTeamsDialog, {
      props: { open: true, assignees: [] },
      global: { provide: { store }, plugins: [store, withQueryClient()] },
    });
    await flushPromises();
    expect(wrapper.findComponent({ name: "OSpinner" }).exists()).toBe(false);
    expect(wrapper.find('[data-test="security-teams-load-error"]').exists()).toBe(true);
    vi.mocked(securityCases.listTeams).mockResolvedValue(okResponse({ teams: [] }) as never);
    await wrapper.find('[data-test="security-teams-retry"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="security-teams-empty"]').exists()).toBe(true);
  });
});
