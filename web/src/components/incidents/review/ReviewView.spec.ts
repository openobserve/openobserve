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

import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import incidents, { type Incident } from "@/services/incidents";
import type { Review } from "@/ts/interfaces/incidentReview";
import { axiosReply } from "@/test/unit/helpers/mockService";
import ReviewView from "./ReviewView.vue";

vi.mock("@/services/incidents", () => ({
  default: {
    getReview: vi.fn(),
    putReview: vi.fn(),
    listIncidentActionItems: vi.fn(),
    listLinks: vi.fn(),
  },
  incidentRequestError: () => undefined,
}));

enableAutoUnmount(afterEach);

const at = Date.parse("2026-11-19T10:05:00Z") * 1_000;
const incident: Incident = {
  id: "incident-1",
  org_id: "test-org",
  status: "resolved",
  phase: "resolved",
  severity: "P2",
  first_alert_at: at,
  last_alert_at: at,
  alert_count: 0,
  created_at: at,
  updated_at: at,
  rca: null,
};

const review: Review = {
  id: "review-1",
  org_id: incident.org_id,
  incident_id: incident.id,
  state: "draft",
  required: true,
  due_at: null,
  overdue: false,
  title: "Checkout errors",
  leadership_summary: "Initial draft",
  body: "",
  sections: {
    impact: "Original impact",
    trigger: "Connections exhausted",
    contributing: [],
    ruled_out: [],
    went_well: "",
    hard: "",
    open_questions: "",
  },
  timeline: [],
  evidence_snapshot: null,
  customer_statement: null,
  ai_sections: ["leadership_summary"],
  source_run_id: null,
  author_email: "lead@example.com",
  approvers: [],
  recipients: [],
  approved_by: null,
  approved_version: null,
  approved_at: null,
  published_at: null,
  published_body: null,
  deliveries: [],
  skip_reason: null,
  version: 4,
  created_at: at,
  updated_at: at,
  draft: { state: "ready", sections: null, requested_at: null, attempts: 1, error: null },
  warnings: [],
};

it("opens a side-by-side merge for a stale PUT and saves against the newer version", async () => {
  const latest: Review = {
    ...review,
    leadership_summary: "A teammate’s draft",
    sections: { ...review.sections, impact: "A teammate’s new impact" },
    version: 5,
    updated_at: at + 1,
  };
  const saved: Review = {
    ...latest,
    leadership_summary: "Merged summary",
    version: 6,
    updated_at: at + 2,
    ai_sections: [],
  };
  vi.mocked(incidents.getReview)
    .mockResolvedValueOnce(axiosReply(review))
    .mockResolvedValueOnce(axiosReply(latest))
    .mockResolvedValue(axiosReply(saved));
  vi.mocked(incidents.putReview)
    .mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { current_version: 5 } },
    })
    .mockResolvedValueOnce(axiosReply(saved));
  vi.mocked(incidents.listIncidentActionItems).mockResolvedValue(axiosReply([]));
  vi.mocked(incidents.listLinks).mockResolvedValue(axiosReply([]));

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/incidents/:id", name: "incidentDetail", component: { render: () => null } }],
  });
  await router.push({
    name: "incidentDetail",
    params: { id: incident.id },
    query: { view: "review" },
  });
  const wrapper = mount(ReviewView, {
    props: {
      incident,
      org: incident.org_id,
      timezone: "UTC",
      viewer: review.author_email,
      admin: false,
      nameOf: (name) => name,
    },
    global: {
      plugins: [router],
      stubs: {
        ReviewActionItems: true,
        ReviewStatusRail: true,
        ReviewTimeline: true,
        ODialog: {
          props: ["open", "title", "primaryButtonLabel"],
          emits: ["click:primary"],
          template: `
            <div v-if="open" role="dialog" :aria-label="title">
              <slot />
              <button data-test="merge-save" @click="$emit('click:primary')">
                {{ primaryButtonLabel }}
              </button>
            </div>
          `,
        },
      },
    },
  });
  await flushPromises();
  await wrapper.get('[data-test="review-edit-section"]').trigger("click");
  await wrapper.get("textarea").setValue("My edits");
  await wrapper.get('[data-test="review-save-section"]').trigger("click");

  await vi.waitFor(() => expect(wrapper.find('[role="dialog"]').exists()).toBe(true));
  expect(incidents.putReview).toHaveBeenNthCalledWith(1, incident.org_id, incident.id, {
    version: 4,
    leadership_summary: "My edits",
  });
  const merge = wrapper.get('[role="dialog"]');
  expect(merge.text()).toContain("Latest · version 5");
  expect(merge.text()).toContain("A teammate’s draft");
  expect(merge.get("textarea").element.value).toBe("My edits");

  await merge.get("textarea").setValue("Merged summary");
  await merge.get('[data-test="merge-save"]').trigger("click");
  await vi.waitFor(() => expect(wrapper.find('[role="dialog"]').exists()).toBe(false));
  expect(incidents.putReview).toHaveBeenNthCalledWith(2, incident.org_id, incident.id, {
    version: 5,
    leadership_summary: "Merged summary",
  });
  expect(wrapper.text()).toContain("A teammate’s new impact");
});
