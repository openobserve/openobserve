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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import threatIntel from "@/services/threat_intel";
import securityIntel from "@/services/securityIntel";

const toastMock = vi.hoisted(() => vi.fn());
const confirmMock = vi.hoisted(() => vi.fn());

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
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/services/securityIntel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityIntel")>());
});
vi.mock("@/services/threat_intel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/threat_intel")>());
});

import SecurityIntelImportDialog from "./SecurityIntelImportDialog.vue";

let wrapper: VueWrapper | null = null;

const list = (name: string) => ({ name, docs: 1, createdAt: null, feed: null, feedUnknown: false });

const mountDialog = (
  mode: "url" | "file",
  {
    unwritableTables = [] as string[],
    ready = true,
    tables = [list("ioc_feed"), list("ioc_other")],
  } = {},
) => {
  wrapper = mount(SecurityIntelImportDialog, {
    props: {
      open: true,
      mode,
      tables,
      existingKeys: {},
      unwritableTables,
      ready,
    },
    global: { plugins: [store] },
  });
  return wrapper;
};

const turnAppendOff = async (w: VueWrapper) => {
  await w.find('[data-test="security-intel-import-append"] button').trigger("click");
};

const importFile = async (opts: Parameters<typeof mountDialog>[1] = {}, append = false) => {
  const w = mountDialog("file", { tables: [], ...opts });
  const input = w.find('[data-test="security-intel-import-file"] input[type="file"]');
  const csv = "indicator\n185.220.101.47\n";
  const file = new File([csv], "iocs.csv", { type: "text/csv" });
  // jsdom's File has no text().
  Object.defineProperty(file, "text", { value: async () => csv });
  Object.defineProperty(input.element, "files", { value: [file] });
  await input.trigger("change");
  if (!append) await turnAppendOff(w);
  await w.find("form").trigger("submit");
  await flushPromises();
};

const subscribe = async (unwritableTables: string[]) => {
  mountDialog("url", { unwritableTables });
  await wrapper
    .find('[data-test="security-intel-import-url"] input')
    .setValue("https://feeds.example.com/ioc.csv");
  await wrapper.find("form").trigger("submit");
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityIntelImportDialog", () => {
  it("refuses a feed append to a list the page could not confirm", async () => {
    await subscribe(["ioc_feed"]);
    await vi.waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: expect.stringContaining("ioc_feed") }),
      ),
    );
    expect(threatIntel.importUrl).not.toHaveBeenCalled();
  });

  it("still appends a feed to a confirmed list while another list is unconfirmed", async () => {
    vi.mocked(threatIntel.importUrl).mockResolvedValue({ data: {} } as never);
    await subscribe(["ioc_other"]);
    await vi.waitFor(() =>
      expect(threatIntel.importUrl).toHaveBeenCalledWith(
        expect.any(String),
        "ioc_feed",
        "https://feeds.example.com/ioc.csv",
        true,
      ),
    );
  });

  describe("replacing a list", () => {
    beforeEach(() => {
      vi.mocked(securityIntel.validate).mockResolvedValue({
        data: {
          values: [{ indicator: "185.220.101.47", type: "ip" }],
          parsed: null,
          max_indicators: 5000,
          room: 5000,
        },
      } as never);
    });

    it("asks before replacing a list the server has, even when the page's inventory lacks it", async () => {
      vi.mocked(threatIntel.tableExists).mockResolvedValue(true);
      confirmMock.mockResolvedValue(false);
      await importFile();
      await vi.waitFor(() => expect(confirmMock).toHaveBeenCalled());
      expect(threatIntel.tableExists).toHaveBeenCalledWith(expect.any(String), "ioc_imported");
      expect(threatIntel.replaceList).not.toHaveBeenCalled();
    });

    it("writes nothing when it cannot check whether the list exists", async () => {
      vi.mocked(threatIntel.tableExists).mockRejectedValue(new Error("streams unavailable"));
      await importFile();
      await vi.waitFor(() =>
        expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
      );
      expect(confirmMock).not.toHaveBeenCalled();
      expect(threatIntel.replaceList).not.toHaveBeenCalled();
    });

    it("creates a new list without asking once the server confirms it does not exist", async () => {
      vi.mocked(threatIntel.tableExists).mockResolvedValue(false);
      vi.mocked(threatIntel.replaceList).mockResolvedValue({ data: {} } as never);
      await importFile();
      await vi.waitFor(() => expect(threatIntel.replaceList).toHaveBeenCalled());
      expect(confirmMock).not.toHaveBeenCalled();
      expect(threatIntel.addIndicators).not.toHaveBeenCalled();
    });

    it("replaces nothing when the org changes while the replace is confirmed", async () => {
      const home = store.state.selectedOrganization;
      vi.mocked(threatIntel.tableExists).mockResolvedValue(true);
      let answer!: (ok: boolean) => void;
      confirmMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      try {
        await importFile();
        await vi.waitFor(() => expect(confirmMock).toHaveBeenCalled());
        store.state.selectedOrganization = { ...home, identifier: "other_org" };
        answer(true);
        await flushPromises();
        expect(threatIntel.replaceList).not.toHaveBeenCalled();
      } finally {
        store.state.selectedOrganization = home;
      }
    });

    it("reports the server's count when an appended indicator was already added", async () => {
      vi.mocked(threatIntel.addIndicators).mockResolvedValue({
        added: 0,
        duplicates: 1,
      } as never);
      await importFile({}, true);
      await vi.waitFor(() => expect(threatIntel.addIndicators).toHaveBeenCalled());
      await flushPromises();
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "info", message: expect.stringContaining("already") }),
      );
      expect(toastMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Added 1") }),
      );
    });

    it("appends a file through the server-side add, never a rewrite", async () => {
      vi.mocked(threatIntel.addIndicators).mockResolvedValue({ added: 1 } as never);
      await importFile({}, true);
      await vi.waitFor(() => expect(threatIntel.addIndicators).toHaveBeenCalled());
      expect(vi.mocked(threatIntel.addIndicators).mock.calls[0][1]).toBe("ioc_imported");
      expect(threatIntel.replaceList).not.toHaveBeenCalled();
      expect(confirmMock).not.toHaveBeenCalled();
    });

    it("asks before a feed replaces a list the server has", async () => {
      vi.mocked(threatIntel.tableExists).mockResolvedValue(true);
      confirmMock.mockResolvedValue(false);
      const w = mountDialog("url", { tables: [] });
      await w
        .find('[data-test="security-intel-import-url"] input')
        .setValue("https://feeds.example.com/ioc.csv");
      await turnAppendOff(w);
      await w.find("form").trigger("submit");
      await flushPromises();
      await vi.waitFor(() => expect(confirmMock).toHaveBeenCalled());
      expect(threatIntel.importUrl).not.toHaveBeenCalled();
    });

    it("writes nothing while the page's lists are not loaded", async () => {
      await importFile({ ready: false });
      await vi.waitFor(() =>
        expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" })),
      );
      expect(threatIntel.tableExists).not.toHaveBeenCalled();
      expect(threatIntel.replaceList).not.toHaveBeenCalled();
    });
  });
});
