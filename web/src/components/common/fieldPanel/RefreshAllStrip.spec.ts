// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import RefreshAllStrip from "./RefreshAllStrip.vue";
import type { RefreshAllState } from "./useRefreshQueue";

const state = (overrides: Partial<RefreshAllState> = {}): RefreshAllState => ({
  open: 3,
  old: 0,
  failed: 0,
  progress: null,
  ...overrides,
});

const WORKING = state({ old: 1, progress: { current: 2, total: 5 } });
const TEXT = '[data-test="field-panel-refresh-all-text"]';
const REFRESH = '[data-test="field-panel-refresh-all-btn"]';
const STOP = '[data-test="field-panel-refresh-all-stop-btn"]';

describe("RefreshAllStrip", () => {
  let wrapper: VueWrapper;

  afterEach(() => wrapper.unmount());

  const mountStrip = (initial: RefreshAllState) => {
    wrapper = mount(RefreshAllStrip, {
      props: { state: initial },
      attachTo: document.body,
      global: {
        plugins: [i18n],
      },
    });
  };

  const click = (selector: string, detail: number) =>
    wrapper
      .find(selector)
      .element.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));

  it.each([
    [state(), "3 open fields", false],
    [state({ open: 1 }), "1 open field", false],
    [state({ old: 1 }), "1 field has old counts", true],
    [state({ old: 3 }), "3 fields have old counts", true],
    [state({ old: 1, failed: 1 }), "1 field failed to update", true],
    [state({ old: 2, failed: 2 }), "2 fields failed to update", true],
    [state({ old: 2, failed: 1 }), "1 field has old counts, 1 failed", true],
    [state({ old: 5, failed: 2 }), "3 fields have old counts, 2 failed", true],
  ])("shows %o as '%s'", (initial, text, refreshable) => {
    mountStrip(initial);

    expect(wrapper.find(TEXT).text()).toBe(text);
    expect(wrapper.find(REFRESH).exists()).toBe(refreshable);
    expect(wrapper.find(STOP).exists()).toBe(false);
  });

  it("shows the progress and Stop while it works", () => {
    mountStrip(WORKING);

    expect(wrapper.find(TEXT).text()).toBe("Updating 2 of 5…");
    expect(wrapper.find(STOP).text()).toBe("Stop");
    expect(wrapper.find(REFRESH).exists()).toBe(false);
  });

  it("keeps the text as the only live region", () => {
    mountStrip(WORKING);

    const live = wrapper
      .findAll('[role="status"], [aria-live]')
      .filter((region) => !region.element.closest('[aria-hidden="true"]'));

    expect(live.map((region) => region.attributes("data-test"))).toEqual([
      "field-panel-refresh-all-text",
    ]);
  });

  it("asks to refresh, then to stop, and ignores the second click of a double click", async () => {
    mountStrip(state({ old: 2 }));
    click(REFRESH, 1);
    await wrapper.setProps({ state: WORKING });
    click(STOP, 2);
    expect(wrapper.emitted("refresh")).toHaveLength(1);
    expect(wrapper.emitted("stop")).toBeUndefined();

    click(STOP, 1);
    await wrapper.setProps({ state: state({ old: 2 }) });
    click(REFRESH, 2);
    expect(wrapper.emitted("stop")).toHaveLength(1);
    expect(wrapper.emitted("refresh")).toHaveLength(1);
  });

  it.each([
    [REFRESH, state({ old: 2 })],
    [STOP, WORKING],
  ])("presses %s once however long Enter is held", (button, initial) => {
    mountStrip(initial);
    const press = (repeat: boolean) => {
      const init = { key: "Enter", repeat, bubbles: true, cancelable: true };
      const event = new KeyboardEvent("keydown", init);
      wrapper.find(button).element.dispatchEvent(event);
      return event;
    };

    // The browser turns each Enter keydown that is not prevented into a click.
    expect(press(false).defaultPrevented).toBe(false);
    expect(press(true).defaultPrevented).toBe(true);
  });

  it("keeps focus as Refresh turns into Stop, back, and goes away", async () => {
    mountStrip(state({ old: 2 }));
    (wrapper.find(REFRESH).element as HTMLElement).focus();

    await wrapper.setProps({ state: WORKING });
    expect(document.activeElement).toBe(wrapper.find(STOP).element);

    await wrapper.setProps({ state: state({ old: 1 }) });
    expect(document.activeElement).toBe(wrapper.find(REFRESH).element);

    await wrapper.setProps({ state: state() });
    expect(document.activeElement).toBe(wrapper.element);
  });

  it("does not take focus from elsewhere when the button goes away", async () => {
    mountStrip(state({ old: 1 }));

    await wrapper.setProps({ state: state() });

    expect(document.activeElement).toBe(document.body);
  });
});
