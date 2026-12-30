// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityHunts, { type Bookmark, type Hunt } from "@/services/securityHunts";
import incidents from "@/services/incidents";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securityHunts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityHunts")>());
});
vi.mock("@/services/incidents", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/incidents")>());
});
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonDisabled"],
    template: `<div v-if="open" class="o-dialog-stub"><slot /></div>`,
  },
}));

import SecurityHuntCaseDialog from "./SecurityHuntCaseDialog.vue";

let wrapper: VueWrapper | null = null;

const HUNT = { id: "h1", name: "LOLBins" } as Hunt;
const bookmark = (id: string): Bookmark => ({
  id,
  huntId: "h1",
  stream: "sysmon_process",
  eventTs: 1_700_000_000_000_000,
  eventId: null,
  fields: {},
  note: "",
  createdBy: "hunter@acme.io",
  createdAt: 1,
  canDelete: true,
});

const mountDialog = async (ids = ["b1", "b2", "b3"]) => {
  wrapper = mount(SecurityHuntCaseDialog, {
    props: { open: true, orgId: "acme", hunt: HUNT, bookmarks: ids.map(bookmark) },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await vi.waitFor(() => expect(securityHunts.promoteToCase).toHaveBeenCalled());
  await flushPromises();
};

beforeEach(() => {
  vi.mocked(incidents.list).mockResolvedValue(okResponse({ incidents: [] }) as never);
  vi.mocked(securityHunts.promoteToCase).mockResolvedValue(okResponse({ id: "case-7" }) as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityHuntCaseDialog", () => {
  it("opens a new case from every bookmark, named by id so later additions stay out", async () => {
    const w = await mountDialog();
    await submit(w);
    expect(securityHunts.promoteToCase).toHaveBeenCalledWith("acme", {
      huntId: "h1",
      bookmarkIds: ["b1", "b2", "b3"],
      title: "Hunt: LOLBins",
      priority: "P3",
      note: "",
    });
    expect(w.emitted("promoted")?.[0]).toEqual(["case-7"]);
  });

  it("sends only the bookmarks left ticked", async () => {
    const w = await mountDialog();
    await w.find('[data-test="security-hunt-case-bookmark-b2"] [role="checkbox"]').trigger("click");
    await submit(w);
    expect(vi.mocked(securityHunts.promoteToCase).mock.calls[0][1]).toMatchObject({
      huntId: "h1",
      bookmarkIds: ["b1", "b3"],
    });
  });

  it("offers every bookmark past the first 200 and promotes one of them on its own", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `b${i + 1}`);
    const w = await mountDialog(ids);
    for (const id of ids.slice(0, 200)) {
      await w
        .find(`[data-test="security-hunt-case-bookmark-${id}"] [role="checkbox"]`)
        .trigger("click");
    }
    const last = w.find('[data-test="security-hunt-case-bookmark-b201"] [role="checkbox"]');
    expect(last.exists()).toBe(true);
    await last.trigger("click");
    await submit(w);
    expect(vi.mocked(securityHunts.promoteToCase).mock.calls[0][1]).toMatchObject({
      bookmarkIds: ["b201"],
    });
  }, 15_000);
});
