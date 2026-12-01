import { DOMWrapper, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { queryClient } from "@/composables/query/queryClient";
import { dismissAll, toastRecords } from "@/lib/feedback/Toast/useToast";
import { incidentKeys } from "@/services/incidents.querykeys";
import { axiosReply, deferredReply } from "@/test/unit/helpers/mockService";
import DuplicateChip from "./DuplicateChip.vue";

const transport = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock("@/services/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/http")>()),
  default: () => transport,
}));

const org = "test-org";
const incidentId = "current";
const base = `/api/v2/${org}/alerts/incidents`;
const linksUrl = `${base}/${incidentId}/links`;
const chip = '[data-test="incident-duplicate-chip"]';
const first = { id: "first", number: 2482 };
const second = { id: "second", number: 2483 };

async function mountChip(ids: string[]) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents/:id", name: "incidentDetail", component: { render: () => null } }],
  });
  await router.push(`/incidents/${incidentId}`);
  return mount(DuplicateChip, {
    props: { org, incidentId, ids },
    attachTo: document.body,
    global: { plugins: [router] },
  });
}

function menuItem(action: string, id: string) {
  const item = document.querySelector(
    `[data-test="incident-duplicate-popover"] [data-test="incident-duplicate-${action}-${id}"]`,
  );
  if (!item) throw new Error(`Missing duplicate menu item ${action}-${id}`);
  return new DOMWrapper(item);
}

afterEach(() => {
  vi.clearAllMocks();
  dismissAll();
});

describe("DuplicateChip", () => {
  it("omits the chip when there are no duplicates", async () => {
    const wrapper = await mountChip([]);
    try {
      expect(wrapper.find(chip).exists()).toBe(false);
      expect(transport.get).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
    }
  });

  it("shows the raw id until the incident number loads", async () => {
    const reply = deferredReply();
    transport.get.mockReturnValue(reply.promise);
    const wrapper = await mountChip([first.id]);
    try {
      expect(wrapper.get(chip).text()).toBe("Possible duplicate: first");
      reply.answer(first);
      await vi.waitFor(() => expect(wrapper.get(chip).text()).toBe("Possible duplicate: INC-2482"));
    } finally {
      wrapper.unmount();
    }
  });

  it("shows the count and links to each duplicate by incident number", async () => {
    transport.get.mockImplementation(async (url: string) =>
      axiosReply(url === `${base}/${first.id}` ? first : second),
    );
    const wrapper = await mountChip([first.id, second.id]);
    try {
      expect(wrapper.get(chip).text()).toBe("2 possible duplicates");
      await wrapper.get(chip).trigger("click");
      await vi.waitFor(() => {
        expect(menuItem("open", first.id).text()).toBe("Open INC-2482");
        expect(menuItem("open", second.id).text()).toBe("Open INC-2483");
      });
      expect(menuItem("open", second.id).attributes("href")).toBe(
        "/incidents/second?org_identifier=test-org",
      );
    } finally {
      wrapper.unmount();
    }
  });

  it.each([true, false])("dismisses the matching duplicate link (reverse=%s)", async (reverse) => {
    const duplicateLink = {
      id: "link-to-dismiss",
      kind: "duplicate",
      state: "suggested",
      incident_id: reverse ? first.id : incidentId,
      related_incident_id: reverse ? incidentId : first.id,
    };
    const links = [
      { ...duplicateLink, id: "unrelated-kind", kind: "related" },
      { ...duplicateLink, id: "unrelated-pair", incident_id: second.id },
      duplicateLink,
    ];
    transport.get.mockImplementation(async (url: string) =>
      axiosReply(url === linksUrl ? links : first),
    );
    transport.patch.mockResolvedValue(axiosReply({ ...duplicateLink, state: "dismissed" }));
    const briefKey = incidentKeys.brief(org, incidentId);
    queryClient.setQueryData(briefKey, { body: { computed_at: 1, related_active: [first.id] } });
    const wrapper = await mountChip([first.id]);
    try {
      await wrapper.get(chip).trigger("click");
      await menuItem("keep-separate", first.id).trigger("click");
      await vi.waitFor(() => expect(wrapper.emitted("dismissed")).toHaveLength(1));
      expect(transport.patch).toHaveBeenCalledExactlyOnceWith(
        `${linksUrl}/${duplicateLink.id}`,
        { state: "dismissed" },
        expect.any(Object),
      );
      expect(queryClient.getQueryState(briefKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryData(briefKey)).toEqual({
        body: { computed_at: 1, related_active: [] },
      });
      expect(queryClient.getQueryState(incidentKeys.links(org, incidentId))?.isInvalidated).toBe(
        true,
      );
    } finally {
      wrapper.unmount();
    }
  });

  it("shows the server message if dismissal fails", async () => {
    const links = [
      {
        id: "link-to-dismiss",
        kind: "duplicate",
        state: "confirmed",
        incident_id: incidentId,
        related_incident_id: first.id,
      },
    ];
    transport.get.mockImplementation(async (url: string) =>
      axiosReply(url === linksUrl ? links : first),
    );
    const message = "This link was already dismissed";
    transport.patch.mockRejectedValue({ response: { data: { message } } });
    const wrapper = await mountChip([first.id]);
    try {
      await wrapper.get(chip).trigger("click");
      await menuItem("keep-separate", first.id).trigger("click");
      await vi.waitFor(() =>
        expect(toastRecords).toContainEqual(expect.objectContaining({ variant: "error", message })),
      );
      expect(wrapper.find(chip).exists()).toBe(true);
      expect(wrapper.emitted("dismissed")).toBeUndefined();
    } finally {
      wrapper.unmount();
    }
  });
});
