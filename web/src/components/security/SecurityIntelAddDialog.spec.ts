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
import store from "@/test/unit/helpers/store";
import threatIntel from "@/services/threat_intel";
import securityIntel from "@/services/securityIntel";

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "title"],
    template: `<div v-if="open" class="o-dialog-stub"><h2>{{ title }}</h2><slot /></div>`,
  },
}));
vi.mock("@/composables/security/useSecurityAccess", async () => {
  const f = await import("@/views/Security/__fixtures__/securityFixtures");
  return { useSecurityAccess: f.mockSecurityAccess };
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/services/threat_intel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/threat_intel")>());
});
vi.mock("@/services/securityIntel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityIntel")>());
});

import SecurityIntelAddDialog from "./SecurityIntelAddDialog.vue";

let wrapper: VueWrapper | null = null;

const list = (name: string) => ({ name, docs: 1, createdAt: null, feed: null, feedUnknown: false });

const addTo = async (unwritableTables: string[]) => {
  wrapper = mount(SecurityIntelAddDialog, {
    props: {
      open: true,
      tables: [list("ioc_manual"), list("ioc_other")],
      existingKeys: {},
      unwritableTables,
      ready: true,
    },
    global: { plugins: [store] },
  });
  await wrapper.find("textarea").setValue("185.220.101.47");
  await wrapper.find("form").trigger("submit");
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityIntelAddDialog", () => {
  it("refuses to append to a list the page could not confirm", async () => {
    await addTo(["ioc_manual"]);
    await vi.waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringContaining("ioc_manual"),
        }),
      ),
    );
    expect(securityIntel.validate).not.toHaveBeenCalled();
    expect(threatIntel.addIndicators).not.toHaveBeenCalled();
  });

  it("still appends to a confirmed list while another list is unconfirmed", async () => {
    vi.mocked(securityIntel.validate).mockResolvedValue({
      data: {
        parsed: {
          valid: [{ indicator: "185.220.101.47", type: "ip" }],
          invalid: [],
          duplicates: 0,
        },
        max_indicators: 10_000,
        room: 9_999,
      },
    } as never);
    vi.mocked(threatIntel.addIndicators).mockResolvedValue({ added: 1 } as never);
    await addTo(["ioc_other"]);
    await vi.waitFor(() => expect(threatIntel.addIndicators).toHaveBeenCalled());
    expect(vi.mocked(threatIntel.addIndicators).mock.calls[0][1]).toBe("ioc_manual");
  });

  it("does not upload when a refresh stops confirming the list during validation", async () => {
    let answer!: (v: unknown) => void;
    vi.mocked(securityIntel.validate).mockReturnValue(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    wrapper = mount(SecurityIntelAddDialog, {
      props: {
        open: true,
        tables: [list("ioc_manual")],
        existingKeys: {},
        unwritableTables: [],
        ready: true,
      },
      global: { plugins: [store] },
    });
    await wrapper.find("textarea").setValue("185.220.101.47");
    await wrapper.find("form").trigger("submit");
    await vi.waitFor(() => expect(securityIntel.validate).toHaveBeenCalled());
    await wrapper.setProps({ unwritableTables: ["ioc_manual"] });
    answer({
      data: {
        parsed: {
          valid: [{ indicator: "185.220.101.47", type: "ip" }],
          invalid: [],
          duplicates: 0,
        },
        max_indicators: 10_000,
        room: 9_999,
      },
    });
    await flushPromises();
    expect(threatIntel.addIndicators).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: expect.stringContaining("ioc_manual") }),
    );
  });

  it("writes nothing when the org changes while the indicators are validated", async () => {
    const home = store.state.selectedOrganization;
    let answer!: (v: unknown) => void;
    vi.mocked(securityIntel.validate).mockReturnValue(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    try {
      await addTo([]);
      await vi.waitFor(() => expect(securityIntel.validate).toHaveBeenCalled());
      expect(vi.mocked(securityIntel.validate).mock.calls[0][0]).toBe(home.identifier);
      store.state.selectedOrganization = { ...home, identifier: "other_org" };
      answer({
        data: {
          parsed: {
            valid: [{ indicator: "185.220.101.47", type: "ip" }],
            invalid: [],
            duplicates: 0,
          },
          max_indicators: 10_000,
          room: 9_999,
        },
      });
      await flushPromises();
      expect(threatIntel.addIndicators).not.toHaveBeenCalled();
    } finally {
      store.state.selectedOrganization = home;
    }
  });

  it("writes nothing when the dialog closes while the indicators are validated", async () => {
    let answer!: (v: unknown) => void;
    vi.mocked(securityIntel.validate).mockReturnValue(
      new Promise((resolve) => (answer = resolve)) as never,
    );
    await addTo([]);
    await vi.waitFor(() => expect(securityIntel.validate).toHaveBeenCalled());
    await wrapper!.setProps({ open: false });
    answer({
      data: {
        parsed: {
          valid: [{ indicator: "185.220.101.47", type: "ip" }],
          invalid: [],
          duplicates: 0,
        },
        max_indicators: 10_000,
        room: 9_999,
      },
    });
    await flushPromises();
    expect(threatIntel.addIndicators).not.toHaveBeenCalled();
    expect(wrapper!.emitted("update:open")).toBeUndefined();
  });

  it("adds nothing while the page's lists are not loaded", async () => {
    wrapper = mount(SecurityIntelAddDialog, {
      props: {
        open: true,
        tables: [],
        existingKeys: {},
        unwritableTables: [],
        ready: false,
      },
      global: { plugins: [store] },
    });
    await wrapper.find("textarea").setValue("185.220.101.47");
    await wrapper.find("form").trigger("submit");
    await flushPromises();
    await vi.waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
    );
    expect(securityIntel.validate).not.toHaveBeenCalled();
    expect(threatIntel.addIndicators).not.toHaveBeenCalled();
  });
});
