// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityIntelFeeds, { type Feed } from "@/services/securityIntelFeeds";
import {
  authorOnly,
  grantAll,
  okResponse,
  readOnly,
} from "@/views/Security/__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());
const confirmMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/securityIntelFeeds", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityIntelFeeds")>());
});
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("@/views/Security/__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: f.mockSecurityAccess,
  };
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));
vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "title"],
    template: `<div v-if="open" class="o-dialog-stub"><h2>{{ title }}</h2><slot /></div>`,
  },
}));

import SecurityIntelFeeds from "./SecurityIntelFeeds.vue";

let wrapper: VueWrapper | null = null;

const SKIPPED = { invalid: 0, unsupported_type: 0, complex_pattern: 0, duplicate: 0, over_cap: 0 };

const URLHAUS: Feed = {
  id: "feed_urlhaus",
  name: "URLhaus recent",
  kind: "urlhaus",
  url: "https://urlhaus.abuse.ch/downloads/csv_recent/",
  collection: null,
  credential: { header: "Auth-Key", value: "{{secrets.ABUSECH}}" },
  cadence_minutes: 60,
  jitter_minutes: 5,
  enabled: true,
  confidence: 75,
  severity: "medium",
  tlp: "clear",
  list_kind: "ioc",
  next_run_at: 1_700_003_600_000_000,
  created_by: "eng@acme.io",
  created_at: 1_700_000_000_000_000,
  updated_at: 1_700_000_000_000_000,
  health: {
    status: "warning",
    last_sync_at: 1_700_000_000_000_000,
    last_success_at: 1_700_000_000_000_000,
    mode: "full",
    duration_ms: 4200,
    added: 410,
    updated: 7,
    unchanged: 20_978,
    expired: 2,
    withdrawn: 300,
    revoked: 1,
    active: 21_388,
    skipped: { ...SKIPPED, invalid: 12, duplicate: 3 },
    warnings: ["12 rows were not indicators"],
    error: null,
  },
};

const MISP: Feed = {
  ...URLHAUS,
  id: "feed_misp",
  name: "Corp MISP",
  kind: "misp",
  url: "https://misp.corp:8443",
  credential: { header: "Authorization", value: "{{secrets.MISP}}" },
  enabled: false,
  next_run_at: null,
  health: {
    ...URLHAUS.health,
    status: "error",
    added: 0,
    updated: 0,
    expired: 0,
    withdrawn: 0,
    revoked: 0,
    active: 0,
    skipped: SKIPPED,
    warnings: [],
    error: "misp.corp resolves to a private address",
  },
};

const mountFeeds = async () => {
  wrapper = mount(SecurityIntelFeeds, {
    global: {
      provide: { store },
      plugins: [store, withQueryClient()],
      stubs: { ORefreshButton: { template: "<button data-test='refresh-stub' />" } },
    },
  });
  await flushPromises();
  return wrapper;
};

const byTest = (w: VueWrapper, test: string) => w.find(`[data-test="${test}"]`);
const fill = (w: VueWrapper, test: string, value: string) =>
  w.find(`[data-test="${test}"] input`).setValue(value);
const choose = (w: VueWrapper, test: string, value: string) =>
  w.findComponent(`[data-test="${test}"]`).vm.$emit("update:modelValue", value);
const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};
/** Edit and Delete sit in the row's menu, which the row reaches through a hidden proxy button. */
const rowAction = (w: VueWrapper, feedName: string, action: string) => {
  const row = w.findAll("tr").find((r) => r.text().includes(feedName))!;
  return row.find(`[data-row-action="${action}"]`);
};
const rejected = (status: number, message: string) =>
  Object.assign(new Error(message), { response: { status, data: { message } } });

beforeEach(() => {
  grantAll();
  vi.mocked(securityIntelFeeds.list).mockResolvedValue(
    okResponse({ feeds: [URLHAUS, MISP] }) as never,
  );
  vi.mocked(securityIntelFeeds.create).mockImplementation(
    async (_org, body) => okResponse({ ...URLHAUS, ...body, id: "feed_new" }) as never,
  );
  vi.mocked(securityIntelFeeds.update).mockImplementation(
    async (_org, id, body) => okResponse({ ...URLHAUS, ...body, id }) as never,
  );
  vi.mocked(securityIntelFeeds.remove).mockResolvedValue(okResponse({}) as never);
  vi.mocked(securityIntelFeeds.sync).mockResolvedValue(
    okResponse({ next_run_at: 1_700_000_000_000_000 }) as never,
  );
  confirmMock.mockResolvedValue(true);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityIntelFeeds", () => {
  it("lists each feed with its type, health and last sync counts", async () => {
    const w = await mountFeeds();
    expect(securityIntelFeeds.list).toHaveBeenCalledWith(
      store.state.selectedOrganization.identifier,
      expect.anything(),
    );
    const urlhaus = w
      .findAll("tr")
      .find((r) => r.text().includes("URLhaus recent"))!
      .text();
    expect(urlhaus).toContain("abuse.ch URLhaus");
    expect(urlhaus).toContain("Synced with warnings");
    expect(urlhaus).toContain("1 warning");
    expect(urlhaus).toContain("21,388");
    expect(urlhaus).toContain("410");
    expect(urlhaus).toContain("303");
    expect(byTest(w, "security-intel-feed-skipped-feed_urlhaus").text()).toContain("15");

    expect(byTest(w, "security-intel-feed-status-feed_misp").text()).toBe("Failed");
    expect(byTest(w, "security-intel-feed-paused-feed_misp").exists()).toBe(true);
    expect(byTest(w, "security-intel-feed-error-feed_misp").text()).toContain(
      "misp.corp resolves to a private address",
    );
  });

  it("counts indicators not valid yet among the skipped, and still reads health without them", async () => {
    const pending: Feed = {
      ...URLHAUS,
      health: { ...URLHAUS.health, skipped: { ...SKIPPED, invalid: 12, pending: 5 } },
    };
    vi.mocked(securityIntelFeeds.list).mockResolvedValue(
      okResponse({ feeds: [pending, MISP] }) as never,
    );
    const w = await mountFeeds();
    const skipped = byTest(w, "security-intel-feed-skipped-feed_urlhaus");
    expect(skipped.text()).toContain("17");
    expect(byTest(w, "security-intel-feed-skipped-feed_misp").text()).toContain("0");
  });

  it("shows an author every write control", async () => {
    authorOnly();
    const w = await mountFeeds();
    expect(byTest(w, "security-intel-feeds-add").exists()).toBe(true);
    expect(byTest(w, "security-intel-feed-sync-feed_urlhaus").exists()).toBe(true);
    expect(byTest(w, "security-intel-feed-disable-feed_urlhaus").exists()).toBe(true);
    expect(rowAction(w, "URLhaus recent", "edit").exists()).toBe(true);
    expect(rowAction(w, "URLhaus recent", "delete").exists()).toBe(true);
  });

  it("shows a reader the table without write controls", async () => {
    readOnly();
    const w = await mountFeeds();
    expect(w.text()).toContain("URLhaus recent");
    expect(byTest(w, "security-intel-feeds-add").exists()).toBe(false);
    expect(byTest(w, "security-intel-feed-sync-feed_urlhaus").exists()).toBe(false);
    expect(byTest(w, "security-intel-feed-disable-feed_urlhaus").exists()).toBe(false);
    expect(w.find("[data-row-action]").exists()).toBe(false);
  });

  it("adds a feed with the credential header its type expects", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feeds-add").trigger("click");
    await fill(w, "security-intel-feed-form-name", "OTX pulses");
    choose(w, "security-intel-feed-form-kind", "otx");
    await flushPromises();
    const header = w.find('[data-test="security-intel-feed-form-header"] input');
    expect((header.element as HTMLInputElement).value).toBe("X-OTX-API-KEY");
    const url = w.find('[data-test="security-intel-feed-form-url"] input');
    expect((url.element as HTMLInputElement).value).toBe("https://otx.alienvault.com");
    await fill(w, "security-intel-feed-form-value", "{{secrets.OTX_KEY}}");
    await submit(w);
    await vi.waitFor(() => expect(securityIntelFeeds.create).toHaveBeenCalled());
    expect(vi.mocked(securityIntelFeeds.create).mock.calls[0][1]).toEqual({
      name: "OTX pulses",
      kind: "otx",
      url: "https://otx.alienvault.com",
      collection: null,
      credential: { header: "X-OTX-API-KEY", value: "{{secrets.OTX_KEY}}" },
      cadence_minutes: 60,
      jitter_minutes: 5,
      enabled: true,
      confidence: 75,
      severity: "medium",
      tlp: "clear",
    });
  });

  it("clears the credential header for CISA KEV and keeps a typed URL", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feeds-add").trigger("click");
    await fill(w, "security-intel-feed-form-url", "https://mirror.example/kev.json");
    choose(w, "security-intel-feed-form-kind", "cisa_kev");
    await flushPromises();
    const header = w.find('[data-test="security-intel-feed-form-header"] input');
    expect((header.element as HTMLInputElement).value).toBe("");
    const url = w.find('[data-test="security-intel-feed-form-url"] input');
    expect((url.element as HTMLInputElement).value).toBe("https://mirror.example/kev.json");
  });

  it("refuses a raw key and a short cadence before sending", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feeds-add").trigger("click");
    await fill(w, "security-intel-feed-form-name", "abuse.ch");
    await fill(w, "security-intel-feed-form-value", "0123456789abcdef");
    await fill(w, "security-intel-feed-form-cadence", "5");
    await submit(w);
    await vi.waitFor(() => expect(w.text()).toContain("A raw key is refused"));
    expect(w.text()).toContain("Enter whole minutes from 15 to 10080");
    expect(securityIntelFeeds.create).not.toHaveBeenCalled();
  });

  it("shows the server's reason when a save is refused", async () => {
    vi.mocked(securityIntelFeeds.create).mockRejectedValue(
      rejected(409, "A feed named 'URLhaus 2' already exists"),
    );
    const w = await mountFeeds();
    await byTest(w, "security-intel-feeds-add").trigger("click");
    await fill(w, "security-intel-feed-form-name", "URLhaus 2");
    await fill(w, "security-intel-feed-form-value", "{{secrets.ABUSECH}}");
    await submit(w);
    await vi.waitFor(() =>
      expect(byTest(w, "security-intel-feed-form-error").text()).toBe(
        "A feed named 'URLhaus 2' already exists",
      ),
    );
  });

  it("edits a feed and keeps its id", async () => {
    const w = await mountFeeds();
    await rowAction(w, "URLhaus recent", "edit").trigger("click");
    await flushPromises();
    const name = w.find('[data-test="security-intel-feed-form-name"] input');
    expect((name.element as HTMLInputElement).value).toBe("URLhaus recent");
    await fill(w, "security-intel-feed-form-cadence", "120");
    await submit(w);
    await vi.waitFor(() => expect(securityIntelFeeds.update).toHaveBeenCalled());
    const [, id, body] = vi.mocked(securityIntelFeeds.update).mock.calls[0];
    expect(id).toBe("feed_urlhaus");
    expect(body).toMatchObject({ cadence_minutes: 120, kind: "urlhaus", enabled: true });
  });

  it("Sync now re-arms the feed and reports a sync that is already running", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feed-sync-feed_urlhaus").trigger("click");
    await vi.waitFor(() =>
      expect(securityIntelFeeds.sync).toHaveBeenCalledWith(expect.any(String), "feed_urlhaus"),
    );
    await vi.waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" })),
    );

    toastMock.mockClear();
    vi.mocked(securityIntelFeeds.sync).mockRejectedValue(
      rejected(409, "a sync of this feed is running"),
    );
    await byTest(w, "security-intel-feed-sync-feed_urlhaus").trigger("click");
    await vi.waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith({
        variant: "info",
        message: "URLhaus recent is already syncing. Try again when it finishes.",
      }),
    );
  });

  it("cannot sync a paused feed", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feed-sync-feed_misp").trigger("click");
    await flushPromises();
    expect(securityIntelFeeds.sync).not.toHaveBeenCalled();
  });

  it("pauses an enabled feed with a PUT of the whole feed", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feed-disable-feed_urlhaus").trigger("click");
    await vi.waitFor(() => expect(securityIntelFeeds.update).toHaveBeenCalled());
    const [, id, body] = vi.mocked(securityIntelFeeds.update).mock.calls[0];
    expect(id).toBe("feed_urlhaus");
    expect(body).toEqual({
      name: "URLhaus recent",
      kind: "urlhaus",
      url: "https://urlhaus.abuse.ch/downloads/csv_recent/",
      collection: null,
      credential: { header: "Auth-Key", value: "{{secrets.ABUSECH}}" },
      cadence_minutes: 60,
      jitter_minutes: 5,
      enabled: false,
      confidence: 75,
      severity: "medium",
      tlp: "clear",
    });
  });

  it("enables a paused feed", async () => {
    const w = await mountFeeds();
    await byTest(w, "security-intel-feed-enable-feed_misp").trigger("click");
    await vi.waitFor(() => expect(securityIntelFeeds.update).toHaveBeenCalled());
    expect(vi.mocked(securityIntelFeeds.update).mock.calls[0][2]).toMatchObject({
      enabled: true,
    });
  });

  it("deletes a feed only after the user confirms", async () => {
    confirmMock.mockResolvedValueOnce(false);
    const w = await mountFeeds();
    await rowAction(w, "Corp MISP", "delete").trigger("click");
    await flushPromises();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(securityIntelFeeds.remove).not.toHaveBeenCalled();

    await rowAction(w, "Corp MISP", "delete").trigger("click");
    await vi.waitFor(() =>
      expect(securityIntelFeeds.remove).toHaveBeenCalledWith(expect.any(String), "feed_misp"),
    );
  });
});
