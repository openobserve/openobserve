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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import i18n from "@/locales";

import AssistantHandoffDialog from "./AssistantHandoffDialog.vue";

const { summary, fullMarkdown, copy } = vi.hoisted(() => ({
  summary: vi.fn(),
  fullMarkdown: vi.fn(),
  copy: vi.fn(),
}));

vi.mock("@/composables/assistant/handoffSummary", () => ({ handoffSummary: summary }));
vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useChatExport: () => ({ fullMarkdown }),
}));
vi.mock("@/utils/clipboard", () => ({ copyToClipboard: copy }));

const SUMMARY = "You are helping fix a production issue in the checkout service.";
const FULL = "# Checkout\n\n```sql\nSELECT 1\n```\n";

let turnSeq = 0;

// Summaries are cached per chat and turn across opens, so each test gets its own turn.
function mountDialog(props: Partial<{ turnId: string | null }> = {}, attachTo?: HTMLElement) {
  turnSeq += 1;
  return mount(AssistantHandoffDialog, {
    attachTo,
    props: { open: true, org: "default", sid: "s1", turnId: `t${turnSeq}`, ...props },
    global: {
      plugins: [i18n],
      stubs: {
        ODialog: {
          props: ["open", "primaryButtonDisabled", "primaryButtonLabel"],
          emits: ["click:primary"],
          template:
            '<section v-if="open"><slot /><button data-test="primary" :disabled="primaryButtonDisabled" @click="$emit(\'click:primary\')">{{ primaryButtonLabel }}</button></section>',
        },
        OCodeBlock: { props: ["code"], template: "<pre>{{ code }}</pre>" },
      },
    },
  });
}

const select = async (wrapper: ReturnType<typeof mountDialog>, mode: "summary" | "full") => {
  await wrapper.get(`[data-test="assistant-handoff-mode-${mode}"]`).trigger("click");
  await flushPromises();
};

afterEach(() => {
  vi.clearAllMocks();
});

describe("AssistantHandoffDialog", () => {
  beforeEach(() => {
    fullMarkdown.mockResolvedValue(FULL);
  });

  it("opens on the full conversation, built locally, with no model call", async () => {
    const wrapper = mountDialog();
    await flushPromises();
    expect(summary).not.toHaveBeenCalled();
    expect(fullMarkdown).toHaveBeenCalledWith("s1");
    expect(wrapper.get('[data-test="assistant-handoff-preview"]').text()).toContain("SELECT 1");
    expect(wrapper.get('[data-test="primary"]').attributes("disabled")).toBeUndefined();
    expect(wrapper.get('[data-test="assistant-handoff-note"]').text()).toContain("[redacted]");
  });

  it("generates the summary only when asked, with Copy unavailable until it arrives", async () => {
    let resolve!: (value: unknown) => void;
    summary.mockReturnValue(new Promise((r) => (resolve = r)));
    const wrapper = mountDialog();
    await flushPromises();
    await select(wrapper, "summary");
    expect(summary).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="assistant-handoff-idle"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="primary"]').attributes("disabled")).toBeDefined();
    await wrapper.get('[data-test="assistant-handoff-generate"]').trigger("click");
    await flushPromises();
    expect(summary).toHaveBeenCalledWith("default", "s1", expect.any(String));
    expect(wrapper.get('[data-test="assistant-handoff-loading"]').text()).toBe(
      "Generating summary…",
    );
    resolve({ text: SUMMARY, turnsUsed: 3, turnsTotal: 3 });
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-handoff-preview"]').text()).toBe(SUMMARY);
    expect(wrapper.get('[data-test="primary"]').attributes("disabled")).toBeUndefined();
  });

  it("names what it prepares: the conversation while the full text builds, not a summary (#21)", async () => {
    let resolve!: (value: string) => void;
    fullMarkdown.mockReturnValue(new Promise((r) => (resolve = r)));
    const wrapper = mountDialog();
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-handoff-loading"]').text()).toBe(
      "Preparing the conversation…",
    );
    resolve(FULL);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-handoff-loading"]').exists()).toBe(false);
  });

  it("keeps the preview the same height as the loading box, so the dialog never jumps (#21)", async () => {
    let resolve!: (value: string) => void;
    fullMarkdown.mockReturnValue(new Promise((r) => (resolve = r)));
    const wrapper = mountDialog();
    await flushPromises();
    // Capped by the viewport too, so a short landscape phone still fits the dialog's buttons.
    const height = "h-[min(22.5rem,60vh)]";
    expect(wrapper.get('[data-test="assistant-handoff-loading"]').classes()).toContain(height);
    resolve(FULL);
    await flushPromises();
    const box = wrapper.get('[data-test="assistant-handoff-ready"]');
    expect(box.classes()).toEqual(expect.arrayContaining([height, "flex-col"]));
    const scroller = box.get('[data-test="assistant-handoff-scroll"]');
    expect(scroller.classes()).toEqual(expect.arrayContaining(["min-h-0", "overflow-y-auto"]));
    expect(scroller.find('[data-test="assistant-handoff-preview"]').exists()).toBe(true);
  });

  it("keeps a generated summary across mode switches and reopening, and regenerates only on request", async () => {
    summary.mockResolvedValue({ text: SUMMARY, turnsUsed: 1, turnsTotal: 1 });
    const wrapper = await generated();
    await select(wrapper, "full");
    await select(wrapper, "summary");
    expect(summary).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="assistant-handoff-preview"]').text()).toBe(SUMMARY);
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();
    await select(wrapper, "summary");
    expect(summary).toHaveBeenCalledTimes(1);
    expect(wrapper.get('[data-test="assistant-handoff-preview"]').text()).toBe(SUMMARY);
    await wrapper.get('[data-test="assistant-handoff-regenerate"]').trigger("click");
    await flushPromises();
    expect(summary).toHaveBeenCalledTimes(2);
  });

  it("says how many turns a long chat's summary kept", async () => {
    summary.mockResolvedValue({ text: SUMMARY, turnsUsed: 2, turnsTotal: 9 });
    const wrapper = await generated();
    expect(wrapper.get('[data-test="assistant-handoff-partial"]').text()).toBe(
      "Summarised the last 2 of 9 turns",
    );
  });

  it("says when the only turn was cut to fit", async () => {
    summary.mockResolvedValue({ text: SUMMARY, turnsUsed: 1, turnsTotal: 1, truncated: true });
    const wrapper = await generated();
    expect(wrapper.get('[data-test="assistant-handoff-partial"]').text()).toBe(
      "Summarised part of the newest turn; it is too long to include whole",
    );
  });

  it("shows the chat error envelope inline and retries", async () => {
    summary.mockRejectedValueOnce({
      response: { status: 402, data: { code: "credits_exhausted", message: "out" } },
    });
    const wrapper = await generated();
    const error = wrapper.get('[data-test="assistant-handoff-error"]');
    expect(error.text()).not.toBe("");
    expect(wrapper.find('[data-test="assistant-handoff-preview"]').exists()).toBe(false);
    summary.mockResolvedValue({ text: SUMMARY, turnsUsed: 1, turnsTotal: 1 });
    await wrapper.get('[data-test="assistant-handoff-retry"]').trigger("click");
    await flushPromises();
    expect(summary).toHaveBeenCalledTimes(2);
    expect(wrapper.get('[data-test="assistant-handoff-preview"]').text()).toBe(SUMMARY);
  });

  it("asks for a saved chat instead of calling the server without a turn", async () => {
    const wrapper = await generated({ turnId: null });
    expect(summary).not.toHaveBeenCalled();
    expect(wrapper.get('[data-test="assistant-handoff-error"]').text()).toContain(
      "Only saved chats can be summarised",
    );
  });

  it("copies the preview and says Copied; a blocked clipboard asks for the shortcut", async () => {
    copy.mockResolvedValueOnce(true);
    const wrapper = mountDialog();
    await flushPromises();
    await wrapper.get('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(copy).toHaveBeenCalledWith(FULL, expect.any(Function), { silent: true });
    expect(wrapper.get('[data-test="primary"]').text()).toBe("Copied");
    copy.mockResolvedValueOnce(false);
    await wrapper.get('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(wrapper.get('[data-test="assistant-handoff-note"]').text()).toMatch(
      /Select the text and press (⌘C|Ctrl\+C)/,
    );
  });

  it("selects the preview when the clipboard is blocked, so the shortcut copies it", async () => {
    copy.mockResolvedValueOnce(false);
    const wrapper = mountDialog({}, document.body);
    await flushPromises();
    await wrapper.get('[data-test="primary"]').trigger("click");
    await flushPromises();
    expect(document.getSelection()?.toString()).toBe(FULL);
    wrapper.unmount();
  });
});

async function generated(props: Partial<{ turnId: string | null }> = {}) {
  const wrapper = mountDialog(props);
  await flushPromises();
  await select(wrapper, "summary");
  await wrapper.get('[data-test="assistant-handoff-generate"]').trigger("click");
  await flushPromises();
  return wrapper;
}
