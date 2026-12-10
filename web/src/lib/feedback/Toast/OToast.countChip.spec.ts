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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { h } from "vue";
import { ToastProvider, ToastViewport } from "reka-ui";
import type { ToastProps } from "./OToast.types";

const tagLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/lib/core/Badge/OTag.vue", async (importOriginal) => {
  tagLoads.count++;
  return importOriginal();
});

import OToast from "./OToast.vue";

const mountToast = (props: ToastProps) =>
  mount(
    { render: () => h(ToastProvider, { duration: 0 }, () => [h(OToast, props), h(ToastViewport)]) },
    { attachTo: document.body },
  );

afterEach(() => {
  document.body.innerHTML = "";
  tagLoads.count = 0;
});

describe("OToast count chip", () => {
  it("does not load the badge code for a toast without a count", async () => {
    mountToast({ id: "1", open: true, title: "Saved", message: "Done" });
    await flushPromises();
    expect(document.body.textContent).toContain("Saved");
    expect(tagLoads.count).toBe(0);
  });

  it("shows the count next to the title once the badge code loads", async () => {
    mountToast({ id: "1", open: true, title: "Failed", message: "x", titleCount: 3 });
    await vi.waitFor(() => expect(document.body.textContent).toContain("Failed3"));
    expect(tagLoads.count).toBe(1);
  });
});
