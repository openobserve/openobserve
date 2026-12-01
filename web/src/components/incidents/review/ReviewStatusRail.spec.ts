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

import { enableAutoUnmount, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import type { Review, ReviewDelivery } from "@/ts/interfaces/incidentReview";
import ReviewStatusRail from "./ReviewStatusRail.vue";

enableAutoUnmount(afterEach);

const at = Date.parse("2026-11-19T10:05:00Z") * 1_000;
const review: Review = {
  id: "review-1",
  org_id: "test-org",
  incident_id: "incident-1",
  state: "in_review",
  required: true,
  due_at: null,
  overdue: false,
  title: "Checkout errors",
  leadership_summary: "Checkout attempts failed.",
  body: "",
  sections: {
    impact: "Checkout retries exhausted.",
    trigger: "The database exceeded its connection limit.",
    contributing: [],
    ruled_out: [],
    went_well: "",
    hard: "",
    open_questions: "",
  },
  timeline: [],
  evidence_snapshot: null,
  customer_statement: null,
  ai_sections: [],
  source_run_id: null,
  author_email: "owner@example.com",
  approvers: ["approver@example.com"],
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

const approve = '[data-test="review-approve"]';
const confirm = '[data-test="review-publish-confirm"]';

function render(changes: Partial<Review> = {}, readonly = false) {
  return mount(ReviewStatusRail, {
    props: { review: { ...review, ...changes }, severity: "P2", timezone: "UTC", readonly },
    slots: { preview: '<p data-test="leadership-preview">Leadership post preview</p>' },
  });
}

describe("Review publish guard", () => {
  it("publishes with one click when all AI sections have been reviewed", async () => {
    const wrapper = render();
    expect(wrapper.get(approve).text()).toBe("Approve and publish");
    await wrapper.get(approve).trigger("click");
    expect(wrapper.emitted("approve")).toEqual([[{ version: 4 }]]);
    expect(wrapper.find(confirm).exists()).toBe(false);
    expect(wrapper.find('[data-test="leadership-preview"]').exists()).toBe(false);
  });

  it("lists every unreviewed section and sends their wire keys in server order", async () => {
    const ai_sections = ["open_questions", "contributing"];
    const wrapper = render({ ai_sections });
    expect(wrapper.get(approve).text()).toBe("Approve and publish · 2 AI sections not reviewed");
    await wrapper.get(approve).trigger("click");

    expect(wrapper.emitted("approve")).toBeUndefined();
    const sections = wrapper.get(confirm).findAll("li");
    expect(sections.map((section) => section.get("button").text())).toEqual([
      "Open questions",
      "Contributing factors",
    ]);
    expect(sections.map((section) => section.get("span.text-text-secondary").text())).toEqual([
      "AI draft",
      "AI draft",
    ]);
    expect(wrapper.find('[data-test="leadership-preview"]').exists()).toBe(true);
    await wrapper.get('[data-test="review-publish-anyway"]').trigger("click");
    expect(wrapper.emitted("approve")).toEqual([[{ version: 4, ack_unreviewed: ai_sections }]]);
  });

  it("disables publish and names the empty required section", () => {
    const wrapper = render({ sections: { ...review.sections, trigger: " " } });
    const button = wrapper.get(approve);
    const description = button.attributes("aria-describedby");
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(wrapper.get(`[id="${description}"]`).text()).toContain("Trigger and cause");
    expect(wrapper.emitted("approve")).toBeUndefined();
  });
});

function delivery(state: ReviewDelivery["state"], approvedVersion = 4): ReviewDelivery {
  return {
    key: state,
    approved_version: approvedVersion,
    channel: "http",
    destination_id: state,
    state,
    attempts: 1,
    last_error: null,
    claimed_at: null,
    sent_at: state === "sent" ? at : null,
  };
}

it("offers Retry only for failed or possibly duplicated deliveries of the current publication", async () => {
  const deliveries = [
    delivery("pending"),
    delivery("sending"),
    delivery("sent"),
    delivery("failed"),
    delivery("possible_duplicate"),
    delivery("superseded"),
    { ...delivery("failed", 3), key: "older" },
  ];
  const wrapper = render({ state: "published", approved_version: 4, deliveries });
  const retries = wrapper.findAll('[data-test="review-retry-delivery"]');
  expect(retries).toHaveLength(2);
  expect(retries.map((button) => button.attributes("aria-label"))).toEqual([
    "Retry delivery to failed",
    "Retry delivery to possible_duplicate",
  ]);
  await retries[0].trigger("click");
  expect(wrapper.emitted("retry")).toEqual([["failed"]]);
});

it("keeps failed deliveries visible on archived incidents with no Retry", () => {
  const wrapper = render(
    { state: "published", approved_version: 4, deliveries: [delivery("failed")] },
    true,
  );
  expect(wrapper.text()).toContain("Failed for failed");
  expect(wrapper.find('[data-test="review-retry-delivery"]').exists()).toBe(false);
});
