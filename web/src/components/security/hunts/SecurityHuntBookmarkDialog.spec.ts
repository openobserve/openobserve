// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityHunts from "@/services/securityHunts";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securityHunts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityHunts")>());
});
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonDisabled"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecurityHuntBookmarkDialog from "./SecurityHuntBookmarkDialog.vue";

let wrapper: VueWrapper | null = null;

const HUNT = {
  id: "h1",
  name: "LOLBins",
  status: "active",
} as const;

const mountDialog = async (fields: Record<string, unknown>, huntId: string | null = "h1") => {
  wrapper = mount(SecurityHuntBookmarkDialog, {
    props: {
      open: true,
      orgId: "acme",
      huntId,
      target: { stream: "sysmon_process", eventTs: 1_700_000_000_000_000, fields },
    },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const checked = (w: VueWrapper) =>
  w
    .findAll('[data-test^="security-hunt-bookmark-field-"] [role="checkbox"]')
    .filter(
      (c) => c.attributes("aria-checked") === "true" || c.attributes("data-state") === "checked",
    ).length;

beforeEach(() => {
  vi.mocked(securityHunts.list).mockResolvedValue(okResponse({ hunts: [HUNT] }) as never);
  vi.mocked(securityHunts.addBookmark).mockImplementation(
    async (_org, huntId, draft) => okResponse({ id: "b1", huntId, ...draft }) as never,
  );
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityHuntBookmarkDialog", () => {
  it("offers every field and ticks the populated ones, at most fifty", async () => {
    const fields: Record<string, unknown> = { empty: "", none: null };
    for (let i = 0; i < 60; i++) fields[`f${i}`] = `v${i}`;
    const w = await mountDialog(fields);
    expect(w.findAll('[data-test^="security-hunt-bookmark-field-"]')).toHaveLength(62);
    expect(checked(w)).toBe(50);
    expect(w.text()).toContain("LOLBins");
  });

  it("posts the reference, the row's id and only the ticked fields into the active hunt", async () => {
    const w = await mountDialog({ _o2_id: "row-9", image: "certutil.exe", blank: "" });
    await w.find('[data-test="security-hunt-bookmark-note"] textarea').setValue("dropper");
    await w.find("form").trigger("submit");
    await vi.waitFor(() => expect(securityHunts.addBookmark).toHaveBeenCalled());
    const [org, huntId, draft] = vi.mocked(securityHunts.addBookmark).mock.calls[0];
    expect([org, huntId]).toEqual(["acme", "h1"]);
    expect(draft).toMatchObject({
      stream: "sysmon_process",
      eventTs: 1_700_000_000_000_000,
      eventId: "row-9",
      fields: { _o2_id: "row-9", image: "certutil.exe" },
      note: "dropper",
    });
    expect(w.emitted("added")?.[0]).toEqual(["h1"]);
  });

  it("asks for a hunt when Events has none open", async () => {
    const w = await mountDialog({ image: "certutil.exe" }, null);
    expect(w.find('[data-test="security-hunt-bookmark-hunt"]').exists()).toBe(true);
    await w.find("form").trigger("submit");
    await flushPromises();
    expect(securityHunts.addBookmark).not.toHaveBeenCalled();
  });
});
