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
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import {
  deleteEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";
import type { StatusPageListItem } from "@/services/status_pages";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import StatusPagesList from "./StatusPagesList.vue";

const mockConfig = vi.hoisted(() => ({ isEnterprise: "false", isCloud: "false" }));
vi.mock("@/aws-exports", () => ({ default: mockConfig }));

const scope = (entityId: string): EditorDraftScope => ({
  kind: "status_page",
  org: store.state.selectedOrganization.identifier,
  entityId,
  userEmail: store.state.userInfo.email,
});

const page = (id: string, name: string) =>
  ({
    id,
    name,
    slug: `slug-${id}`,
    visibility: 1,
    health: "operational",
    component_count: 1,
    updated_at: 1793108642000000,
  }) as unknown as StatusPageListItem;

let wrapper: VueWrapper | null = null;

describe("StatusPagesList draft dots", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("marks the rows with a draft, and follows the store live", async () => {
    writeEditorDraft(scope("sp1"), { data: {} });
    wrapper = mount(StatusPagesList, {
      attachTo: document.body,
      props: { pages: [page("sp1", "Public"), page("sp2", "Internal")] },
      global: { plugins: [i18n, store] },
    });
    await flushPromises();

    expect(wrapper.find('[data-test="status-pages-sp1-draft-dot"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="status-pages-sp2-draft-dot"]').exists()).toBe(false);
    // The name tooltips itself only while cut, never as an always-on repeat beside the dot.
    const names = wrapper.findAllComponents(OTruncatedText).map((n) => n.text());
    expect(names).toEqual(expect.arrayContaining(["Public", "Internal"]));
    expect(
      wrapper.findAllComponents(OTooltip).some((tip) => tip.props("content") === "Public"),
    ).toBe(false);

    writeEditorDraft(scope("sp2"), { data: {} });
    deleteEditorDraft(scope("sp1"));
    await flushPromises();
    expect(wrapper.find('[data-test="status-pages-sp1-draft-dot"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="status-pages-sp2-draft-dot"]').exists()).toBe(true);
  });
});

describe("StatusPagesList locked row-menu items", () => {
  const LOCKED = ["post-update", "view-updates", "domains"];
  const itemStub = { template: "<div><slot /><slot name='icon-right' /></div>" };
  const mountList = () =>
    mount(StatusPagesList, {
      props: { pages: [page("sp1", "Public")] },
      global: {
        plugins: [i18n, store],
        stubs: {
          ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
          ODropdownItem: itemStub,
          ODropdownSeparator: true,
        },
      },
    });
  const has = (w: VueWrapper, name: string) =>
    w.find(`[data-test="status-pages-${name}-item-sp1"]`).exists();

  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
    mockConfig.isEnterprise = "false";
    mockConfig.isCloud = "false";
  });
  afterEach(() => useHideEnterpriseFeatures().setHidden(false));

  it("keeps the locked items on OSS while the switch is off", () => {
    const w = mountList();
    LOCKED.forEach((name) => expect(has(w, name)).toBe(true));
    expect(w.find('[data-test="status-pages-post-update-lock-sp1"]').exists()).toBe(true);
  });

  it("drops the three locked items on OSS while the switch is on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    const w = mountList();
    LOCKED.forEach((name) => expect(has(w, name)).toBe(false));
    expect(has(w, "copy-url")).toBe(true);
    expect(has(w, "delete")).toBe(true);
  });

  it("leaves the items live on Enterprise while the switch is on", () => {
    mockConfig.isEnterprise = "true";
    useHideEnterpriseFeatures().setHidden(true);
    const w = mountList();
    LOCKED.forEach((name) => expect(has(w, name)).toBe(true));
    expect(w.find('[data-test="status-pages-post-update-lock-sp1"]').exists()).toBe(false);
  });
});
