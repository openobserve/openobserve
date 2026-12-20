// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import OTextarea from "./OTextarea.vue";

describe("OTextarea", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders without errors", () => {
    wrapper = mount(OTextarea);
    expect(wrapper.exists()).toBe(true);
  });

  it("renders the header and footer slots inside the bordered frame, around the text", () => {
    wrapper = mount(OTextarea, {
      slots: { header: '<p data-testid="head">h</p>', footer: '<p data-testid="foot">f</p>' },
    });
    const frame = wrapper.find("textarea").element.parentElement!;
    expect(frame.className).toContain("border");
    expect(frame.className).toContain("flex-col");
    expect([...frame.children].map((el) => el.tagName)).toEqual(["P", "TEXTAREA", "P"]);
  });

  it("renders the same markup as before the underlay slot when none is given", () => {
    wrapper = mount(OTextarea, {
      props: { id: "t", autogrow: true, maxRows: 6, modelValue: "hi" },
      attrs: { "data-test": "box" },
      slots: { header: "<p>h</p>", footer: "<p>f</p>" },
    });
    expect(wrapper.html()).toMatchInlineSnapshot(`
      "<div data-test="box" class="flex flex-col gap-1 w-full">
        <!-- Label -->
        <!--v-if-->
        <!-- Textarea wrapper -->
        <div class="flex items-stretch w-full rounded-default border transition-[color,background-color,border-color,box-shadow] duration-150 ring-offset-1 ring-offset-surface-base bg-input-bg border-input-border hover:border-input-border-hover focus-within:border-input-border-focus flex-col">
          <p>h</p><textarea id="t" rows="1" data-test="box-field" style="overflow: auto; max-height: calc(6lh + 1rem);" class="min-w-0 flex-1 bg-transparent outline-none text-input-text placeholder:text-input-placeholder disabled:cursor-not-allowed px-3 py-2 text-sm min-h-0 resize-none" value="hi"></textarea>
          <p>f</p>
        </div><!-- Bottom row: helpText / error / counter -->
        <!--v-if-->
      </div>"
    `);
  });

  it("draws the underlay in a positioned box with the textarea, the text on top", () => {
    wrapper = mount(OTextarea, {
      attrs: { "data-test": "box" },
      slots: { header: "<p>h</p>", underlay: '<div data-testid="under">u</div>' },
    });
    const textarea = wrapper.get("textarea").element;
    const box = textarea.parentElement!;
    expect(box.getAttribute("data-test")).toBe("box-underlay");
    expect(box.classList).toContain("relative");
    expect([...box.children].map((el) => el.tagName)).toEqual(["DIV", "TEXTAREA"]);
    expect(box.firstElementChild!.getAttribute("data-testid")).toBe("under");
    expect(textarea.classList).toContain("relative");
    expect(box.parentElement!.className).toContain("border");
  });

  it("keeps the row layout when no frame slot is given", () => {
    wrapper = mount(OTextarea);
    expect(wrapper.find("textarea").element.parentElement!.className).not.toContain("flex-col");
  });

  it("renders a textarea element", () => {
    wrapper = mount(OTextarea);
    expect(wrapper.find("textarea").exists()).toBe(true);
  });

  it("renders label when prop is provided", () => {
    wrapper = mount(OTextarea, { props: { label: "Description" } });
    expect(wrapper.find("label").text()).toBe("Description");
  });

  it("emits update:modelValue on input", async () => {
    wrapper = mount(OTextarea, { props: { modelValue: "" } });
    await wrapper.find("textarea").setValue("hello world");
    const emitted = wrapper.emitted("update:modelValue");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toBe("hello world");
  });

  it("shows error message when provided", () => {
    wrapper = mount(OTextarea, {
      props: { error: true, errorMessage: "Required field" },
    });
    expect(wrapper.text()).toContain("Required field");
  });

  it("shows helpText when provided", () => {
    wrapper = mount(OTextarea, {
      props: { helpText: "Enter a description" },
    });
    expect(wrapper.text()).toContain("Enter a description");
  });

  it("is disabled when disabled prop is true", () => {
    wrapper = mount(OTextarea, { props: { disabled: true } });
    expect(wrapper.find("textarea").attributes("disabled")).toBeDefined();
  });

  it("shows counter when maxlength is set", () => {
    wrapper = mount(OTextarea, {
      props: { maxlength: 200, modelValue: "hello" },
    });
    expect(wrapper.text()).toContain("5/200");
  });

  it("puts inputAttrs on the textarea itself and exposes focus and the element", async () => {
    wrapper = mount(OTextarea, {
      props: { inputAttrs: { "aria-label": "Message", "data-x": "1" } },
      attrs: { "data-test": "box" },
      attachTo: document.body,
    });
    const textarea = wrapper.get("textarea");
    expect(textarea.attributes("aria-label")).toBe("Message");
    expect(textarea.attributes("data-x")).toBe("1");
    expect(wrapper.get('[data-test="box"]').attributes("aria-label")).toBeUndefined();
    const vm = wrapper.vm as unknown as { focus(): void; textarea: HTMLTextAreaElement | null };
    vm.focus();
    expect(document.activeElement).toBe(textarea.element);
    expect(vm.textarea).toBe(textarea.element);
  });

  it("gives an informative placeholder secondary-text contrast with placeholderTone strong", () => {
    wrapper = mount(OTextarea, {
      props: { placeholderTone: "strong", placeholder: "Ask" as never },
    });
    expect(wrapper.get("textarea").classes()).toContain("placeholder:text-text-secondary");
    wrapper = mount(OTextarea, { props: { placeholder: "Ask" as never } });
    expect(wrapper.get("textarea").classes()).toContain("placeholder:text-input-placeholder");
  });

  it("routes aria-* attrs to the real control, not the wrapper", () => {
    wrapper = mount(OTextarea, {
      attrs: { "aria-label": "Name", "aria-labelledby": "lbl", "aria-describedby": "desc" },
    });
    const control = wrapper.find("textarea");
    expect(control.attributes("aria-label")).toBe("Name");
    expect(control.attributes("aria-labelledby")).toBe("lbl");
    expect(control.attributes("aria-describedby")).toBe("desc");
    expect(wrapper.element.getAttribute("aria-label")).toBeNull();
    expect(wrapper.element.getAttribute("aria-labelledby")).toBeNull();
    expect(wrapper.element.getAttribute("aria-describedby")).toBeNull();
  });

  it("warns when mounted without a label or aria name", () => {
    vi.stubEnv("MODE", "development");
    vi.stubGlobal("CSS", { escape: (v: string) => v });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mount(OTextarea).unmount();
    mount(OTextarea, { attrs: { "aria-label": "Name" } }).unmount();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("OTextarea"));
  });

  it("re-measures an autogrow field when its width changes after mount", async () => {
    let fire: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          fire = cb;
        }
        observe() {}
        disconnect() {}
      },
    );
    wrapper = mount(OTextarea, { props: { autogrow: true, placeholder: "Ask" } });
    const el = wrapper.find("textarea").element;
    let width = 60;
    let height = 120;
    Object.defineProperty(el, "clientWidth", { get: () => width });
    Object.defineProperty(el, "scrollHeight", { get: () => height });
    await nextTick();
    await nextTick();
    expect(el.style.height).toBe("120px");
    width = 340;
    height = 24;
    fire();
    expect(el.style.height).toBe("24px");
  });

  it("re-measures an autogrow field when its placeholder changes", async () => {
    wrapper = mount(OTextarea, { props: { autogrow: true, placeholder: "A long one" } });
    const el = wrapper.find("textarea").element;
    Object.defineProperty(el, "scrollHeight", { get: () => 24 });
    await wrapper.setProps({ placeholder: "Short" });
    await nextTick();
    expect(el.style.height).toBe("24px");
  });
});
