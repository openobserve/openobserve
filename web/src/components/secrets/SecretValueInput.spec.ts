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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { z } from "zod";

import i18n from "@/locales";
import OForm from "@/lib/forms/Form/OForm.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { createTestQueryClient, withQueryClient } from "@/test/unit/helpers/queryClient";
import store from "@/test/unit/helpers/store";
import SecretPicker from "./SecretPicker.vue";
import SecretValueFormInput from "./SecretValueFormInput.vue";
import SecretValueInput from "./SecretValueInput.vue";
import { hostPortDestination } from "./secretRefs";

vi.mock("@/aws-exports", () => ({ default: { isCloud: "false", isEnterprise: "true" } }));
vi.mock("@/services/secrets", () => ({ default: { list: vi.fn(), create: vi.fn() } }));

let mounted: VueWrapper[] = [];
const q = (id: string) => document.querySelector<HTMLElement>(`[data-test="${id}"]`);
const plugins = () => [i18n, store, withQueryClient(createTestQueryClient())];

function renderPlain(props: Record<string, unknown>) {
  const wrapper = mount(SecretValueInput, {
    props: { "data-test": "v", ...props },
    global: { plugins: plugins() },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return wrapper;
}

function renderForm(value: string, props: Record<string, unknown> = {}) {
  const Host = defineComponent({
    setup() {
      const form = useOForm<{ token: string }>({
        defaultValues: { token: value },
        schema: z.object({ token: z.string() }),
        onSubmit: () => {},
      });
      return { form };
    },
    render() {
      return h(OForm, { form: this.form, id: "host" }, () => [
        h(SecretValueFormInput, { name: "token", "data-test": "v", ...props }),
      ]);
    },
  });
  const wrapper = mount(Host, { global: { plugins: plugins() }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

const formValue = (w: VueWrapper) =>
  (w.vm as unknown as { form: { state: { values: { token: string } } } }).form.state.values.token;

describe("SecretValueInput", () => {
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("is a password field until the value holds a ref", async () => {
    const wrapper = renderPlain({ modelValue: "s3cr3t" });
    expect(q("v-field")?.getAttribute("type")).toBe("password");
    await wrapper.setProps({ modelValue: "{{secrets.tok}}" });
    expect(q("v-field")?.getAttribute("type")).toBe("text");
  });

  it("keeps its own type when not masked", () => {
    renderPlain({ modelValue: "AKIA", masked: false });
    expect(q("v-field")?.getAttribute("type")).toBe("text");
  });

  it("replaces the whole value with a picked ref", () => {
    const wrapper = renderPlain({ modelValue: "old" });
    wrapper.findComponent(SecretPicker).vm.$emit("pick", "tok");
    expect(wrapper.emitted("update:modelValue")?.at(-1)).toEqual(["{{secrets.tok}}"]);
  });

  it("says where a ref goes, for a URL or a host:port destination", async () => {
    const wrapper = renderPlain({
      modelValue: "{{secrets.tok}}",
      destinationUrl: "https://api.example.com",
    });
    expect(document.body.textContent).toContain("Uses tok. Sent only to api.example.com.");
    await wrapper.setProps({ destination: hostPortDestination("box.example.com", 22) });
    expect(document.body.textContent).toContain("Sent only to box.example.com:22.");
  });

  it("names the picker after the field unless told otherwise", () => {
    renderPlain({ modelValue: "" });
    expect(q("v-picker-btn")).not.toBeNull();
    renderPlain({ modelValue: "", pickerDataTest: "other-picker" });
    expect(q("other-picker-btn")).not.toBeNull();
  });
});

describe("SecretValueFormInput", () => {
  afterEach(() => {
    mounted.forEach((w) => w.unmount());
    mounted = [];
    document.body.innerHTML = "";
  });

  it("writes a picked ref into its form field and shows it as text", async () => {
    const wrapper = renderForm("s3cr3t", { destinationUrl: "https://api.example.com" });
    expect(q("v-field")?.getAttribute("type")).toBe("password");
    wrapper.findComponent(SecretPicker).vm.$emit("pick", "tok");
    await flushPromises();
    expect(formValue(wrapper)).toBe("{{secrets.tok}}");
    expect(q("v-field")?.getAttribute("type")).toBe("text");
    expect(document.body.textContent).toContain("Uses tok. Sent only to api.example.com.");
  });

  it("offers no picker where refs are refused, and notes a typed one", async () => {
    renderForm("xapp-{{secrets.tok}}", { refusesRefs: true, helpText: "Field help" });
    await flushPromises();
    expect(q("v-picker-btn")).toBeNull();
    expect(document.body.textContent).toContain("This field can't hold a secret.");
  });

  it("keeps the help text while a refused field holds no ref", async () => {
    renderForm("xapp-1", { refusesRefs: true, helpText: "Field help" });
    await flushPromises();
    expect(document.body.textContent).toContain("Field help");
  });

  it("hides the picker on request", () => {
    renderForm("", { noPicker: true });
    expect(q("v-picker-btn")).toBeNull();
  });
});
