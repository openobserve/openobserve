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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import securitySigma from "@/services/securitySigma";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securitySigma", () => ({
  default: { detectionContent: vi.fn(), updateDetectionContent: vi.fn() },
}));
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "primaryButtonLabel", "primaryButtonDisabled", "primaryButtonLoading"],
    emits: ["click:primary"],
    template: `<div v-if="open"><button data-test="primary" :disabled="primaryButtonDisabled" :data-loading="primaryButtonLoading" @click="$emit('click:primary')">{{ primaryButtonLabel }}</button><slot /></div>`,
  },
}));

import SecurityContentUpdateDialog from "./SecurityContentUpdateDialog.vue";

let wrapper: VueWrapper | null = null;

const target = (alertId: string) => ({ alertId, name: alertId, stream: "s", sourceType: "" });
const content = (version: number) => ({
  state: "update_available",
  installed_version: 1,
  latest_version: version,
  superseded_by: null,
  installed_yaml: "title: a\n",
  latest_yaml: `title: a${version}\n`,
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityContentUpdateDialog", () => {
  it("drops a preview that answers after the dialog moved to another detection", async () => {
    let answerA: (value: unknown) => void = () => {};
    vi.mocked(securitySigma.detectionContent).mockImplementation((_org, alertId) =>
      alertId === "A"
        ? (new Promise((resolve) => (answerA = resolve)) as any)
        : (new Promise(() => {}) as any),
    );
    wrapper = mount(SecurityContentUpdateDialog, {
      props: { open: true, orgId: "acme", target: target("A"), canAuthor: true },
    });
    await flushPromises();
    await wrapper.setProps({ target: target("B") });
    answerA(okResponse(content(2)));
    await flushPromises();
    expect(wrapper.find('[data-test="security-content-update-latest"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="primary"]').attributes("disabled")).toBeDefined();
    await wrapper.find('[data-test="primary"]').trigger("click");
    expect(securitySigma.updateDetectionContent).not.toHaveBeenCalled();
  });

  it("updates the detection its preview was loaded for", async () => {
    vi.mocked(securitySigma.detectionContent).mockResolvedValue(okResponse(content(2)) as any);
    vi.mocked(securitySigma.updateDetectionContent).mockResolvedValue(
      okResponse({ id: "B", version: 2, sql: "" }) as any,
    );
    wrapper = mount(SecurityContentUpdateDialog, {
      props: { open: true, orgId: "acme", target: target("B"), canAuthor: true },
    });
    await flushPromises();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(securitySigma.updateDetectionContent).toHaveBeenCalledWith("acme", "B");
  });

  it("leaves a newer detection's preview open when an earlier update finishes", async () => {
    let finishA: (value: unknown) => void = () => {};
    vi.mocked(securitySigma.detectionContent).mockImplementation(
      (_org, alertId) => Promise.resolve(okResponse(content(alertId === "A" ? 2 : 3))) as any,
    );
    vi.mocked(securitySigma.updateDetectionContent).mockImplementation(
      () => new Promise((resolve) => (finishA = resolve)) as any,
    );
    wrapper = mount(SecurityContentUpdateDialog, {
      props: { open: true, orgId: "acme", target: target("A"), canAuthor: true },
    });
    await flushPromises();
    await wrapper.find('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(securitySigma.updateDetectionContent).toHaveBeenCalledWith("acme", "A");
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true, target: target("B") });
    await flushPromises();
    expect(wrapper.find('[data-test="security-content-update-latest"]').text()).toContain("3");
    expect(wrapper.find('[data-test="primary"]').attributes("data-loading")).not.toBe("true");
    finishA(okResponse({ id: "A", version: 2, sql: "" }));
    await flushPromises();
    expect(wrapper.emitted("updated")).toEqual([[2]]);
    expect(wrapper.emitted("update:open")).toBeUndefined();
    expect(wrapper.find('[data-test="primary"]').attributes("data-loading")).not.toBe("true");
  });
});
