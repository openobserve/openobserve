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
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import { copyToClipboard } from "@/utils/clipboard";
import IncidentRunbookRow from "./IncidentRunbookRow.vue";

vi.mock("@/utils/clipboard", () => ({ copyToClipboard: vi.fn() }));

describe("IncidentRunbookRow", () => {
  it("names the alert, shows the address, opens in a new tab and copies the link", async () => {
    const url = "https://wiki.example.com/oom";
    const wrapper = mount(IncidentRunbookRow, {
      props: { runbook: { alertName: "pod_oom", url, address: "wiki.example.com/oom" } },
      global: { plugins: [i18n] },
    });

    expect(wrapper.text()).toContain("Runbook for pod_oom");
    expect(wrapper.get('[data-test="incident-runbook-address"]').text()).toBe(
      "wiki.example.com/oom",
    );
    const open = wrapper.get('[data-test="incident-runbook-open"]');
    expect(open.attributes()).toMatchObject({ href: url, target: "_blank" });
    expect(open.attributes("rel")).toContain("noopener");
    await wrapper.get('[data-test="incident-runbook-copy"]').trigger("click");
    expect(vi.mocked(copyToClipboard).mock.calls[0][0]).toBe(url);
  });
});
