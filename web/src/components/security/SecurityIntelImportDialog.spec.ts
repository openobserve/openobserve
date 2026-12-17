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
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: vi.fn().mockResolvedValue(true) }),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/services/threat_intel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/threat_intel")>());
});

import SecurityIntelImportDialog from "./SecurityIntelImportDialog.vue";

let wrapper: VueWrapper | null = null;

const list = (name: string) => ({ name, docs: 1, createdAt: null, feed: null, feedUnknown: false });

const subscribe = async (unwritableTables: string[]) => {
  wrapper = mount(SecurityIntelImportDialog, {
    props: {
      open: true,
      mode: "url",
      tables: [list("ioc_feed"), list("ioc_other")],
      existingKeys: {},
      tableColumns: {},
      unwritableTables,
    },
    global: { plugins: [store] },
  });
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
});
