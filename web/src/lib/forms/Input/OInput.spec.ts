// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { defineComponent, nextTick, ref } from "vue";
import OInput from "./OInput.vue";

describe("OInput", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
  });

  it("renders without errors", () => {
    wrapper = mount(OInput);
    expect(wrapper.exists()).toBe(true);
  });

  it("defaults to the 28px sm box with a soft focus glow, not a solid ring", () => {
    wrapper = mount(OInput);
    const box = wrapper.find(".bg-input-bg").classes();
    expect(box).toContain("h-7");
    expect(box).toContain("focus-within:ring-input-focus-glow");
    expect(box).not.toContain("focus-within:ring-focus-ring-accent");
  });

  it.each([
    ["xs", "h-6"],
    ["md", "h-8"],
    ["lg", "h-9"],
  ] as const)("sizes the %s box", (size, expected) => {
    wrapper = mount(OInput, { props: { size } });
    expect(wrapper.find(".bg-input-bg").classes()).toContain(expected);
  });

  it("renders a text input by default", () => {
    wrapper = mount(OInput);
    expect(wrapper.find("input").attributes("type")).toBe("text");
    expect(wrapper.find("input").attributes("spellcheck")).toBeUndefined();
  });

  it("passes spellcheck through to the input", () => {
    wrapper = mount(OInput, { props: { spellcheck: "false" } });
    expect(wrapper.find("input").attributes("spellcheck")).toBe("false");
  });

  it("renders a textarea when type is textarea", () => {
    wrapper = mount(OInput, { props: { type: "textarea" } });
    expect(wrapper.find("textarea").exists()).toBe(true);
    expect(wrapper.find("input").exists()).toBe(false);
  });

  it("renders label when prop is provided", () => {
    wrapper = mount(OInput, { props: { label: "Username" } });
    expect(wrapper.find("label").text()).toBe("Username");
  });

  it("emits update:modelValue on input", async () => {
    wrapper = mount(OInput, { props: { modelValue: "" } });
    await wrapper.find("input").setValue("hello");
    const emitted = wrapper.emitted("update:modelValue");
    expect(emitted).toBeTruthy();
    expect(emitted![0][0]).toBe("hello");
  });

  it("shows error message when provided", () => {
    wrapper = mount(OInput, { props: { error: true, errorMessage: "Required field" } });
    expect(wrapper.text()).toContain("Required field");
  });

  it("points aria-describedby at the error message so it is announced", () => {
    wrapper = mount(OInput, { props: { error: true, errorMessage: "Required field" } });
    const input = wrapper.find("input");
    const describedBy = input.attributes("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(input.attributes("aria-invalid")).toBe("true");
    // The referenced node must actually exist and carry the message —
    // a dangling aria-describedby announces nothing.
    const target = wrapper.find(`#${describedBy}`);
    expect(target.exists()).toBe(true);
    expect(target.text()).toContain("Required field");
  });

  it.each(["text", "textarea"] as const)(
    "preserves caller descriptions and the built-in error for %s",
    (type) => {
      wrapper = mount(OInput, {
        props: { type, id: "level", error: true, errorMessage: "Required field" },
        attrs: { "aria-describedby": "level-help level-error level-help" },
        slots: { append: '<span id="level-help">Choose a level</span>' },
      });
      const input = wrapper.find(type === "textarea" ? "textarea" : "input");
      const ids = input.attributes("aria-describedby").split(" ");
      expect(ids).toEqual(["level-help", "level-error"]);
      expect(ids.map((id) => wrapper.find(`#${id}`).text())).toEqual([
        "Choose a level",
        "Required field",
      ]);
      expect(wrapper.findAll("#level-error")).toHaveLength(1);
    },
  );

  it("sets no aria-describedby when there is no error to describe", () => {
    wrapper = mount(OInput, { props: { errorMessage: "Required field" } });
    expect(wrapper.find("input").attributes("aria-describedby")).toBeUndefined();
  });

  it("sets no dangling aria-describedby when the message is rendered elsewhere", () => {
    // `error` with no `errorMessage` yields " " — OFormInput's #error slot owns
    // the text, so this component renders no message node to point at.
    wrapper = mount(OInput, { props: { error: true } });
    expect(wrapper.find("input").attributes("aria-describedby")).toBeUndefined();
    expect(wrapper.find("input").attributes("aria-invalid")).toBe("true");
  });

  it("describes the textarea variant too", () => {
    wrapper = mount(OInput, {
      props: { type: "textarea", error: true, errorMessage: "Too long" },
    });
    const ta = wrapper.find("textarea");
    expect(ta.attributes("aria-invalid")).toBe("true");
    const describedBy = ta.attributes("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(wrapper.find(`#${describedBy}`).text()).toContain("Too long");
  });

  it("shows helpText when provided", () => {
    wrapper = mount(OInput, { props: { helpText: "Enter your name" } });
    expect(wrapper.text()).toContain("Enter your name");
  });

  it("shows clear button when clearable and value is non-empty", () => {
    wrapper = mount(OInput, {
      props: { clearable: true, modelValue: "hello" },
    });
    expect(wrapper.find('button[aria-label="Clear"]').exists()).toBe(true);
  });

  it("does not show clear button when value is empty", () => {
    wrapper = mount(OInput, { props: { clearable: true, modelValue: "" } });
    expect(wrapper.find('button[aria-label="Clear"]').exists()).toBe(false);
  });

  it("emits clear event when clear button is clicked", async () => {
    wrapper = mount(OInput, {
      props: { clearable: true, modelValue: "hello" },
    });
    await wrapper.find('button[aria-label="Clear"]').trigger("click");
    expect(wrapper.emitted("clear")).toBeTruthy();
    expect(wrapper.emitted("update:modelValue")![0][0]).toBe("");
  });

  it("is disabled when disabled prop is true", () => {
    wrapper = mount(OInput, { props: { disabled: true } });
    expect(wrapper.find("input").attributes("disabled")).toBeDefined();
  });

  it("shows counter when maxlength is set", () => {
    wrapper = mount(OInput, {
      props: { maxlength: 20, modelValue: "hello" },
    });
    expect(wrapper.text()).toContain("5/20");
  });

  it("emits debounced update when debounce is set", async () => {
    vi.useFakeTimers();

    wrapper = mount(OInput, {
      props: { modelValue: "", debounce: 200 },
    });

    await wrapper.find("input").setValue("hello");
    expect(wrapper.emitted("update:modelValue")).toBeFalsy();

    vi.advanceTimersByTime(200);
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toBe("hello");

    vi.useRealTimers();
  });

  it("applies model number modifier on emit", async () => {
    wrapper = mount(OInput, {
      props: {
        modelValue: "",
        modelModifiers: { number: true },
      },
    });

    await wrapper.find("input").setValue("42");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toBe(42);
  });

  it("formats time mask before emitting value", async () => {
    wrapper = mount(OInput, {
      props: {
        modelValue: "",
        mask: "time",
      },
    });

    await wrapper.find("input").setValue("1234");
    expect(wrapper.emitted("update:modelValue")?.[0]?.[0]).toBe("12:34");
  });
});

describe("OInput — password reveal", () => {
  const mountPassword = (props: Record<string, unknown> = {}) =>
    mount(OInput, {
      props: { type: "password", modelValue: "hunter2", revealable: true, ...props },
      attrs: { "data-test": "secret" },
    });

  it("offers no toggle unless asked for", () => {
    const wrapper = mount(OInput, { props: { type: "password", modelValue: "x" } });
    expect(wrapper.find("[aria-pressed]").exists()).toBe(false);
  });

  it("keeps password values out of DOM attributes while editing and revealing", async () => {
    const wrapper = mountPassword();
    const field = () => wrapper.get<HTMLInputElement>('[data-test="secret-field"]');
    expect(field().element.value).toBe("hunter2");
    expect(field().attributes("value")).toBeUndefined();

    await field().setValue("replacement");
    await wrapper.setProps({ modelValue: "replacement" });
    expect(wrapper.emitted("update:modelValue")?.[0]).toEqual(["replacement"]);
    expect(field().attributes("value")).toBeUndefined();

    await wrapper.get('[data-test="secret-reveal"]').trigger("click");
    expect(field().attributes("type")).toBe("text");
    expect(field().element.value).toBe("replacement");
    expect(field().attributes("value")).toBeUndefined();
    wrapper.unmount();
  });

  it("preserves the password caret when v-model echoes an edit", async () => {
    const wrapper = mount(
      defineComponent({
        components: { OInput },
        setup: () => ({ value: ref("hunter2") }),
        template: '<OInput v-model="value" type="password" revealable />',
      }),
      { attachTo: document.body },
    );
    const input = wrapper.get<HTMLInputElement>("input").element;
    input.focus();
    input.setSelectionRange(2, 2);
    input.setRangeText("X", 2, 2, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(input.selectionStart).toBe(3);

    await nextTick();
    expect(input.value).toBe("huXnter2");
    expect(input.selectionStart).toBe(3);
    expect(input.hasAttribute("value")).toBe(false);
    wrapper.unmount();
  });

  it.each(["text", "email", "number"] as const)(
    "preserves the value attribute for %s inputs",
    (type) => {
      const wrapper = mount(OInput, { props: { type, modelValue: "42" } });
      expect(wrapper.get<HTMLInputElement>("input").element.value).toBe("42");
      expect(wrapper.get("input").attributes("value")).toBe("42");
      wrapper.unmount();
    },
  );

  it("offers no toggle on a field that is not masked to begin with", () => {
    const wrapper = mount(OInput, {
      props: { type: "text", modelValue: "x", revealable: true },
    });
    expect(wrapper.find("[aria-pressed]").exists()).toBe(false);
  });

  it("swaps the rendered type without changing what the field IS", async () => {
    const wrapper = mountPassword();
    const field = () => wrapper.get('[data-test="secret-field"]');
    expect(field().attributes("type")).toBe("password");

    await wrapper.get('[data-test="secret-reveal"]').trigger("click");
    expect(field().attributes("type")).toBe("text");
    // The prop is untouched, so the form still treats it as a password.
    expect(wrapper.props("type")).toBe("password");

    await wrapper.get('[data-test="secret-reveal"]').trigger("click");
    expect(field().attributes("type")).toBe("password");
  });

  it("announces which way it will move", async () => {
    const wrapper = mountPassword();
    const toggle = () => wrapper.get('[data-test="secret-reveal"]');
    expect(toggle().attributes("aria-pressed")).toBe("false");
    await toggle().trigger("click");
    expect(toggle().attributes("aria-pressed")).toBe("true");
  });

  // A type change must never leave a value on screen that the new type masks.
  it("re-masks when the field stops being a revealable password", async () => {
    const wrapper = mountPassword();
    await wrapper.get('[data-test="secret-reveal"]').trigger("click");
    expect(wrapper.get('[data-test="secret-field"]').attributes("type")).toBe("text");

    await wrapper.setProps({ revealable: false });
    expect(wrapper.get('[data-test="secret-field"]').attributes("type")).toBe("password");

    await wrapper.setProps({ revealable: true });
    expect(wrapper.get('[data-test="secret-field"]').attributes("type")).toBe("password");
  });

  it("stays out of the tab order, like the clear button", () => {
    expect(mountPassword().get('[data-test="secret-reveal"]').attributes("tabindex")).toBe("-1");
  });
});

describe("OInput — inputAttrs", () => {
  it("puts the attributes on the native input, after its own, so an accessible name and description stick", () => {
    const wrapper = mount(OInput, {
      props: {
        modelValue: "",
        inputAttrs: { "aria-label": "Ask", "aria-describedby": "line-1" },
      },
    });
    const input = wrapper.find("input");
    expect(input.attributes("aria-label")).toBe("Ask");
    expect(input.attributes("aria-describedby")).toBe("line-1");
    expect(wrapper.element.getAttribute("aria-label")).toBeNull();
  });
});
