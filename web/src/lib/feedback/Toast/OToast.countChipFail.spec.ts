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
import { mount } from "@vue/test-utils";
import { h } from "vue";
import { ToastProvider, ToastViewport } from "reka-ui";

// The badge chunk fails to load, as it does offline or after a deploy renamed it.
vi.mock("@/lib/core/Badge/OTag.vue", () => {
  throw new Error("chunk load failed");
});

import OToast from "./OToast.vue";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("OToast when the count chip chunk fails to load", () => {
  it("reports the error and still shows the toast", async () => {
    const errorHandler = vi.fn();
    const props = { id: "1", open: true, title: "Failed", message: "Body", titleCount: 2 };
    mount(
      {
        render: () => h(ToastProvider, { duration: 0 }, () => [h(OToast, props), h(ToastViewport)]),
      },
      { attachTo: document.body, global: { config: { errorHandler } } },
    );
    await vi.waitFor(() => expect(errorHandler).toHaveBeenCalled());
    expect(String(errorHandler.mock.calls[0][2])).toContain("async component loader");
    expect(document.body.textContent).toContain("Failed");
    expect(document.body.textContent).toContain("Body");
  });
});
