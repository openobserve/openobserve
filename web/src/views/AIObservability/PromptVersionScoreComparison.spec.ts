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

// @vitest-environment jsdom

import { flushPromises, mount } from "@vue/test-utils";
import { expect, it, vi } from "vitest";

const load = vi.hoisted(() => vi.fn());
vi.mock("./usePromptAnalytics", () => ({ loadPromptVersionScoreComparison: load }));

import PromptVersionScoreComparison from "./PromptVersionScoreComparison.vue";

const scores = (p50: number) => ({
  left: { version: 1, p50, iqr: 0.1 },
  right: { version: 2, p50, iqr: 0.1 },
});

it("shows the last pair picked, and aborts reads it no longer needs", async () => {
  const pending: Array<(value: unknown) => void> = [];
  load.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  const wrapper = mount(PromptVersionScoreComparison, {
    props: { orgId: "acme", promptId: "prompt-1", versions: [1, 2] },
  });
  await wrapper.setProps({ versions: [2, 3] });
  const signal = (call: number) => load.mock.calls[call][3] as AbortSignal;
  expect([signal(0).aborted, signal(1).aborted]).toEqual([true, false]);

  pending[1](scores(0.75));
  await flushPromises();
  pending[0](scores(0.25));
  await flushPromises();
  expect(wrapper.text()).toContain("0.750");
  expect(wrapper.text()).not.toContain("0.250");

  await wrapper.setProps({ versions: [3, 4] });
  wrapper.unmount();
  expect(signal(2).aborted).toBe(true);
});
