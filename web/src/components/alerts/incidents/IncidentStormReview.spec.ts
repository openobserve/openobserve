import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { queryClient } from "@/composables/query/queryClient";
import { type Incident, type IncidentLink } from "@/services/incidents";
import { axiosReply } from "@/test/unit/helpers/mockService";
import IncidentStormReview from "./IncidentStormReview.vue";

const transport = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/services/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/http")>()),
  default: () => transport,
}));

const now = 1_700_000_000_000;
const base = "/api/v2/default/alerts/incidents";
const banner = '[data-test="incident-storm-banner"]';
const first = {
  id: "active-1",
  phase: "open",
  severity: "P1",
  number: 10,
} satisfies Partial<Incident>;
const second = {
  id: "active-2",
  phase: "open",
  severity: "P2",
  number: 11,
} satisfies Partial<Incident>;
const third = {
  id: "case-1",
  phase: "open",
  severity: "P1",
  security_case: true,
} satisfies Partial<Incident>;
const duplicate = {
  incident_id: first.id,
  related_incident_id: second.id,
  kind: "duplicate",
  state: "suggested",
} satisfies Partial<IncidentLink>;

async function mountStorm() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents/:id", name: "incidentDetail", component: { render: () => null } }],
  });
  await router.push("/incidents/active-1");
  return mount(IncidentStormReview, {
    props: { org: "default", now },
    global: {
      plugins: [router],
      stubs: {
        ODialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
        MergeDialog: true,
      },
    },
  });
}

afterEach(() => {
  transport.get.mockReset();
  queryClient.clear();
});

describe("Incident storm grouping", () => {
  it("uses the filtered server count and offers Merge for visible duplicate pairs", async () => {
    transport.get.mockImplementation(async (url: string) => {
      if (!url.endsWith("/links"))
        return axiosReply({ incidents: [first, second, third], total: 17 });
      return axiosReply(
        url.includes(first.id) ? [duplicate, { ...duplicate, related_incident_id: third.id }] : [],
      );
    });
    const wrapper = await mountStorm();
    try {
      await vi.waitFor(() => expect(wrapper.get(banner).text()).toContain("17 incidents"));
      expect(transport.get.mock.calls[0]?.[0]).toContain(`${base}?`);
      expect(transport.get.mock.calls[0]?.[0]).toContain("phase=not_recovering");
      expect(transport.get.mock.calls[0]?.[0]).toContain(`start_time=${(now - 600_000) * 1000}`);
      await wrapper.get('[data-test="incident-storm-review"]').trigger("click");
      await vi.waitFor(() => {
        const buttons = wrapper.findAll("button").filter((button) => button.text() === "Merge");
        expect(buttons).toHaveLength(1);
        expect(wrapper.text()).toContain("INC-10 · INC-11");
      });
    } finally {
      wrapper.unmount();
    }
  });
});
