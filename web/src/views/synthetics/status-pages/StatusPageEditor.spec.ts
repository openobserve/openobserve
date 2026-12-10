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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";

// ── Mocks (hoisted by Vitest) ──────────────────────────────────────────────

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: (key: string) => key })),
}));

const {
  mockGet,
  mockListDomains,
  mockRotateSlug,
  mockRouterPush,
  mockRoute,
  mockCopyToClipboard,
  mockToast,
  mockConfig,
} = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockListDomains: vi.fn(),
  mockRotateSlug: vi.fn(),
  mockRouterPush: vi.fn(),
  mockRoute: { params: { id: "page-1" } as Record<string, string>, query: {} },
  mockCopyToClipboard: vi.fn(),
  mockToast: vi.fn(() => vi.fn()),
  mockConfig: { isCloud: "true", isEnterprise: "false" } as Record<string, string>,
}));

vi.mock("vue-router", () => ({
  useRoute: () => mockRoute,
  useRouter: () => ({ push: mockRouterPush }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

vi.mock("@/services/status_pages", () => ({
  default: {
    get: mockGet,
    listDomains: mockListDomains,
    update: vi.fn(),
    updateComponents: vi.fn(),
    rotateSlug: mockRotateSlug,
  },
}));

vi.mock("@/services/synthetics", () => ({
  default: { listByFolderId: vi.fn().mockResolvedValue({ data: { checks: [] } }) },
}));

vi.mock("@/utils/commons", () => ({
  getFoldersListByType: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: mockToast,
}));

vi.mock("@/utils/clipboard", () => ({ copyToClipboard: mockCopyToClipboard }));

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "org-1" },
      zoConfig: { build_type: "enterprise", custom_logo_img: "" },
    },
  }),
}));

vi.mock("@/aws-exports", () => ({
  default: mockConfig,
}));

// ── Component under test ───────────────────────────────────────────────────

import StatusPageEditor from "./StatusPageEditor.vue";
import StatusPagePreview from "./StatusPagePreview.vue";
import type { StatusPageDomain } from "@/services/status_pages";
import { builtInView, proxyView } from "@/test/unit/helpers/statusPageDomains";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";

// ── Stubs ──────────────────────────────────────────────────────────────────

// The focus assertion needs a real focusable <input> in the document, so
// OInput is stubbed down to one rather than shallow-rendered away.
const OInputStub = {
  props: ["modelValue", "label", "placeholder"],
  emits: ["update:modelValue"],
  template:
    "<div :data-test=\"$attrs['data-test']\"><input :data-test=\"$attrs['data-test'] ? $attrs['data-test'] + '-field' : undefined\" :value=\"modelValue\" @input=\"$emit('update:modelValue', $event.target.value)\" /></div>",
};

const OButtonStub = {
  props: ["variant", "size", "iconLeft", "disabled", "loading", "type", "form"],
  emits: ["click"],
  template:
    "<button :data-test=\"$attrs['data-test']\" @click=\"$emit('click')\"><slot /></button>",
};

const passThrough = (tag = "div") => ({
  template: `<${tag} :data-test="$attrs['data-test']"><slot /></${tag}>`,
});

const OSplitterStub = {
  props: ["modelValue", "limits", "separatorClass"],
  template: "<div><slot name='before' /><slot name='after' /></div>",
};

const OPageLayoutStub = {
  props: ["title", "subtitle", "back", "titleOverflow", "bleed"],
  template: "<div><slot name='actions' /><slot /></div>",
};

const OFormStub = {
  props: ["id", "form"],
  template: "<form><slot :isSubmitting='false' /></form>",
};

const OFormSectionStub = {
  props: ["title"],
  template: "<section :data-test=\"$attrs['data-test']\"><slot name='actions' /><slot /></section>",
};

const OFieldStub = {
  props: ["name", "label", "placeholder", "type", "rows", "required", "helpText", "width"],
  template: "<div :data-test=\"$attrs['data-test'] || name\"><slot /></div>",
};

function makeWrapper() {
  return mount(StatusPageEditor, {
    attachTo: document.body,
    global: {
      stubs: {
        OPageLayout: OPageLayoutStub,
        OForm: OFormStub,
        OFormSection: OFormSectionStub,
        OSplitter: OSplitterStub,
        OInput: OInputStub,
        OButton: OButtonStub,
        OFormInput: OFieldStub,
        OFormColor: OFieldStub,
        OFormSwitch: OFieldStub,
        OFormToggleGroup: OFieldStub,
        OToggleGroupItem: passThrough("span"),
        OSelect: OFieldStub,
        OFile: OFieldStub,
        OTooltip: true,
        OIcon: true,
        OSpinner: true,
        StatusPagePreview: true,
        EditorDraftDialogs: true,
      },
    },
  });
}

function pageFixture() {
  return {
    id: "page-1",
    name: "Acme Status",
    slug: "acme",
    description: "",
    brand_name: "",
    accent_color: "",
    logo_img: "",
    favicon_img: "",
    visibility: 1,
    password_set: false,
    noindex: false,
    show_uptime_percent: true,
    show_timeline_bars: true,
    confirm_failures: 0,
    confirm_recovery: 0,
    components: [],
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("StatusPageEditor", () => {
  let wrapper: VueWrapper;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue({ data: pageFixture() });
    mockListDomains.mockResolvedValue({ data: [] });
    mockRoute.params = { id: "page-1" };
    mockConfig.isCloud = "true";
    mockConfig.isEnterprise = "false";
  });

  afterEach(() => {
    wrapper?.unmount();
  });

  describe("public URL", () => {
    const SLUG_URL = `${window.location.origin}/status/acme`;
    const PROBED = { ...builtInView().evidence, probe_checked_at: 1_700_100_000_000_000 };

    const serving = (overrides: Partial<StatusPageDomain> = {}) =>
      builtInView({
        serving_state: "serving",
        is_holder: true,
        verification_state: 1,
        evidence: PROBED,
        ...overrides,
      });

    // The field, the copied text and the preview's public-url prop, as one customer sees them.
    async function mountWithDomains(domains: StatusPageDomain[] | Error) {
      if (domains instanceof Error) mockListDomains.mockRejectedValue(domains);
      else mockListDomains.mockResolvedValue({ data: domains });
      wrapper = makeWrapper();
      await flushPromises();
      await wrapper.find('[data-test="status-page-editor-copy-url"]').trigger("click");
      return {
        field: wrapper.text(),
        copied: mockCopyToClipboard.mock.calls.at(-1)?.[0],
        preview: wrapper.findComponent(StatusPagePreview).props("publicUrl"),
      };
    }

    it("is https://<domain>/ in the field, the copy and the preview for a serving domain", async () => {
      const url = await mountWithDomains([serving({ domain: "status.brand.com" })]);

      expect(mockListDomains).toHaveBeenCalledWith("org-1", "page-1", { silentForbidden: true });
      expect(url.field).toContain("https://status.brand.com/");
      expect(url.field).not.toContain(SLUG_URL);
      expect(url.copied).toBe("https://status.brand.com/");
      expect(url.preview).toBe("https://status.brand.com/");
    });

    it.each([false, true])("rotates only the slug (custom URL displayed: %s)", async (custom) => {
      const customUrl = "https://status.brand.com/";
      await mountWithDomains(custom ? [serving({ domain: "status.brand.com" })] : []);
      mockRotateSlug.mockResolvedValueOnce({ data: { slug: "rotated" } });

      const button = wrapper.get('[data-test="status-page-editor-rotate-slug"]');
      expect(button.text()).toBe(custom ? "statusPages.rotateSlugOnly" : "statusPages.rotateSlug");
      await button.trigger("click");
      await flushPromises();

      expect(mockRotateSlug).toHaveBeenCalledExactlyOnceWith("org-1", "page-1");
      expect(mockToast).toHaveBeenCalledWith({
        variant: "success",
        message: custom ? "statusPages.toast.slugOnlyRotated" : "statusPages.toast.slugRotated",
      });
      const expectedUrl = custom ? customUrl : `${window.location.origin}/status/rotated`;
      expect(wrapper.text()).toContain(expectedUrl);
      expect(wrapper.findComponent(StatusPagePreview).props("publicUrl")).toBe(expectedUrl);
      await wrapper.get('[data-test="status-page-editor-copy-url"]').trigger("click");
      expect(mockCopyToClipboard.mock.calls.at(-1)?.[0]).toBe(expectedUrl);
    });

    it.each([
      ["pending", builtInView({ serving_state: "pending" })],
      ["verified with proxy_mode", proxyView({ serving_state: "verified", reason: "proxy_mode" })],
      ["waiting_for_dns", builtInView({ serving_state: "waiting_for_dns" })],
      ["setting_up", builtInView({ serving_state: "setting_up" })],
      ["not_serving", builtInView({ serving_state: "not_serving" })],
      ["serving without probe evidence", serving({ evidence: builtInView().evidence })],
    ])("is the slug URL for a domain that is %s", async (_label, view) => {
      const url = await mountWithDomains([view]);

      expect(url.field).toContain(SLUG_URL);
      expect(url.copied).toBe(SLUG_URL);
      expect(url.preview).toBe(SLUG_URL);
    });

    it("is the slug URL with no domain", async () => {
      const url = await mountWithDomains([]);

      expect(url.copied).toBe(SLUG_URL);
      expect(url.preview).toBe(SLUG_URL);
    });

    it("is the slug URL, and shows no toast, when the domains cannot be loaded", async () => {
      const url = await mountWithDomains(new Error("boom"));

      expect(url.field).toContain(SLUG_URL);
      expect(url.copied).toBe(SLUG_URL);
      expect(url.preview).toBe(SLUG_URL);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it("takes the serving domain with the smaller created_at, whatever the list order", async () => {
      const older = serving({ id: "a", domain: "old.brand.com", created_at: 1_000 });
      const newer = serving({ id: "b", domain: "new.brand.com", created_at: 2_000 });

      expect((await mountWithDomains([newer, older])).preview).toBe("https://old.brand.com/");
      wrapper.unmount();
      expect((await mountWithDomains([older, newer])).preview).toBe("https://old.brand.com/");
    });

    it("loads no domains for a page that is not saved yet", async () => {
      mockRoute.params = {};
      wrapper = makeWrapper();
      await flushPromises();

      expect(mockListDomains).not.toHaveBeenCalled();
    });

    it("loads no domains in a build that is neither Cloud nor Enterprise", async () => {
      mockConfig.isCloud = "false";
      const url = await mountWithDomains([serving({ domain: "status.brand.com" })]);

      expect(mockListDomains).not.toHaveBeenCalled();
      expect(url.preview).toBe(SLUG_URL);
    });

    it("loads the domains in an Enterprise build that is not Cloud", async () => {
      mockConfig.isCloud = "false";
      mockConfig.isEnterprise = "true";
      const url = await mountWithDomains([serving({ domain: "status.brand.com" })]);

      expect(mockListDomains).toHaveBeenCalledWith("org-1", "page-1", { silentForbidden: true });
      expect(url.preview).toBe("https://status.brand.com/");
    });
  });

  describe("branding layout", () => {
    it("renders the logo field and the accent colour field inside one shared row", async () => {
      wrapper = makeWrapper();
      await flushPromises();

      const row = wrapper.find('[data-test="status-page-branding-row"]');
      expect(row.exists()).toBe(true);
      expect(row.find('[data-test="status-page-logo-field"]').exists()).toBe(true);
      expect(row.find('[data-test="status-page-accent-color"]').exists()).toBe(true);
    });

    it("keeps both fields in the shared row when a logo preview is present", async () => {
      mockGet.mockResolvedValue({ data: { ...pageFixture(), logo_img: "AAAA" } });
      wrapper = makeWrapper();
      await flushPromises();

      const row = wrapper.find('[data-test="status-page-branding-row"]');
      expect(row.find('[data-test="status-page-logo-preview"]').exists()).toBe(true);
      expect(row.find('[data-test="status-page-accent-color"]').exists()).toBe(true);
    });

    it("keeps the favicon apart from the logo", async () => {
      mockGet.mockResolvedValue({ data: { ...pageFixture(), favicon_img: "AAABAAEA" } });
      wrapper = makeWrapper();
      await flushPromises();

      const row = wrapper.find('[data-test="status-page-branding-row"]');
      const favicon = row.find('[data-test="status-page-favicon-preview"]');
      expect(favicon.attributes("src")).toBe("data:image/x-icon;base64,AAABAAEA");
      expect(row.find('[data-test="status-page-logo-preview"]').exists()).toBe(false);
      expect(row.find('[data-test="status-page-logo-upload"]').exists()).toBe(true);
    });

    it("previews an SVG logo with its real media type", async () => {
      mockGet.mockResolvedValue({ data: { ...pageFixture(), logo_img: "PHN2ZyB4bWxucz0i" } });
      wrapper = makeWrapper();
      await flushPromises();

      const logo = wrapper.find('[data-test="status-page-logo-preview"]');
      expect(logo.attributes("src")).toBe("data:image/svg+xml;base64,PHN2ZyB4bWxucz0i");
    });
  });

  describe("branding images with the Enterprise opt-out", () => {
    const { setHidden } = useHideEnterpriseFeatures();
    const logo = '[data-test="status-page-logo-field"]';
    const favicon = '[data-test="status-page-favicon-field"]';

    beforeEach(() => {
      localStorage.clear();
      setHidden(false);
      mockConfig.isCloud = "false";
      mockConfig.isEnterprise = "false";
    });

    afterEach(() => setHidden(false));

    it("keeps the locked logo and favicon pickers on OSS when the opt-out is off", async () => {
      wrapper = makeWrapper();
      await flushPromises();
      expect(wrapper.find(logo).exists()).toBe(true);
      expect(wrapper.find(favicon).exists()).toBe(true);
    });

    it("drops the locked pickers on OSS when the opt-out is on", async () => {
      setHidden(true);
      wrapper = makeWrapper();
      await flushPromises();
      expect(wrapper.find(logo).exists()).toBe(false);
      expect(wrapper.find(favicon).exists()).toBe(false);
      expect(wrapper.find('[data-test="status-page-accent-color"]').exists()).toBe(true);
    });

    it("keeps a picker that already holds an image so it can be cleared", async () => {
      setHidden(true);
      mockGet.mockResolvedValue({ data: { ...pageFixture(), logo_img: "AAAA" } });
      wrapper = makeWrapper();
      await flushPromises();
      expect(wrapper.find(logo).exists()).toBe(true);
      expect(wrapper.find(favicon).exists()).toBe(false);
    });

    it("keeps the pickers on Enterprise with the opt-out on", async () => {
      setHidden(true);
      mockConfig.isEnterprise = "true";
      wrapper = makeWrapper();
      await flushPromises();
      expect(wrapper.find(logo).exists()).toBe(true);
      expect(wrapper.find(favicon).exists()).toBe(true);
    });

    it("keeps the pickers on Cloud with the opt-out on", async () => {
      setHidden(true);
      mockConfig.isCloud = "true";
      wrapper = makeWrapper();
      await flushPromises();
      expect(wrapper.find(logo).exists()).toBe(true);
      expect(wrapper.find(favicon).exists()).toBe(true);
    });
  });

  describe("adding a component", () => {
    it("appends a new component row", async () => {
      wrapper = makeWrapper();
      await flushPromises();

      expect(wrapper.findAll('[data-test^="status-page-component-row-"]')).toHaveLength(0);

      await wrapper.find('[data-test="status-page-add-component"]').trigger("click");
      await flushPromises();

      expect(wrapper.findAll('[data-test^="status-page-component-row-"]')).toHaveLength(1);
    });

    it("moves keyboard focus into the new row's name input", async () => {
      wrapper = makeWrapper();
      await flushPromises();

      await wrapper.find('[data-test="status-page-add-component"]').trigger("click");
      await flushPromises();

      const input = wrapper.find('[data-test="status-page-component-name-0-field"]');
      expect(input.exists()).toBe(true);
      expect(document.activeElement).toBe(input.element);
    });

    it("focuses the second row's input, not the first, on a second add", async () => {
      wrapper = makeWrapper();
      await flushPromises();

      await wrapper.find('[data-test="status-page-add-component"]').trigger("click");
      await flushPromises();
      await wrapper.find('[data-test="status-page-add-component"]').trigger("click");
      await flushPromises();

      const second = wrapper.find('[data-test="status-page-component-name-1-field"]');
      expect(second.exists()).toBe(true);
      expect(document.activeElement).toBe(second.element);
    });

    it("scrolls the new row's input into view gently", async () => {
      const scrollSpy = vi.fn();
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scrollSpy;
      try {
        wrapper = makeWrapper();
        await flushPromises();

        await wrapper.find('[data-test="status-page-add-component"]').trigger("click");
        await flushPromises();

        expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
      } finally {
        Element.prototype.scrollIntoView = original;
      }
    });
  });
});
