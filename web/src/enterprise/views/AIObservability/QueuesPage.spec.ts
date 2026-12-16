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

const mockList = vi.fn();
const mockPush = vi.fn();

vi.mock("@/services/llm-queues.service", () => ({
  default: { list: (...args: unknown[]) => mockList(...args) },
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({ push: mockPush })),
  useRoute: vi.fn(() => ({ params: {}, query: {} })),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/types/i18n")>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: { name: "OPageLayout", template: "<div><slot name='actions' /><slot /></div>" },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns"],
    template: `<div class="o-table">
      <template v-for="row in data" :key="row.id"><slot name="cell-actions" :row="row" /></template>
    </div>`,
  },
}));

import { flushPromises, mount } from "@vue/test-utils";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import QueuesPage from "./QueuesPage.vue";

const queue = (id: string, reviewedCount: number, totalCount: number) => ({
  id,
  name: id,
  description: "",
  targetDatasetId: "d1",
  targetDatasetName: "goldens",
  allowedRefTypes: ["trace"],
  scoreConfigs: [],
  reviewedCount,
  totalCount,
});

describe("QueuesPage row actions", () => {
  it("shows Review as an icon named by aria-label and tooltip, and opens the Workbench", async () => {
    mockList.mockResolvedValue([queue("q1", 1, 3), queue("q2", 3, 3)]);
    const wrapper = mount(QueuesPage, {
      global: { plugins: [withQueryClient()], stubs: { ODrawer: true } },
    });
    await flushPromises();

    const reviews = wrapper.findAllComponents('[data-test="ai-queues-review-btn"]');
    expect(reviews).toHaveLength(1);
    const review = reviews[0];
    expect(review.props("size")).toBe("icon-sm");
    expect(review.props("variant")).toBe("ghost");
    expect(review.text()).toBe("");
    expect(review.attributes("aria-label")).toBe("aiObservability.queues.review");
    expect(review.findComponent({ name: "OTooltip" }).props("content")).toBe(
      "aiObservability.queues.review",
    );
    expect(wrapper.find('[data-test="ai-queues-cleared"]').exists()).toBe(true);

    await review.trigger("click");
    expect(mockPush).toHaveBeenCalledWith({
      name: "aiQueueWorkbench",
      params: { id: "q1" },
      query: { org_identifier: "test-org", from: "queues" },
    });
  });
});
