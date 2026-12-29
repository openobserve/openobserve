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

import { shallowMount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import OInput from "@/lib/forms/Input/OInput.vue";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import AdvisorConditionEditor from "./AdvisorConditionEditor.vue";
import type { EditableTerm } from "./advisorRule";

const term: EditableTerm = { column: "message", operator: "re_match", value: "a" };
const mountEditor = (errors = [undefined, undefined] as (ReturnType<typeof raw> | undefined)[]) =>
  shallowMount(AdvisorConditionEditor, {
    props: { fields: ["message"], modelValue: [term, { ...term, value: "b" }], errors },
    global: { plugins: [i18n] },
  });
const emitted = (wrapper: ReturnType<typeof mountEditor>) =>
  wrapper.emitted<[EditableTerm[]]>("update:modelValue")!.at(-1)![0];

describe("AdvisorConditionEditor", () => {
  it("marks a term as visited when its box is left, and clears the mark while typing", async () => {
    const wrapper = mountEditor();
    const input = wrapper.findAllComponents(OInput)[1];
    input.vm.$emit("blur", new FocusEvent("blur"));
    expect(emitted(wrapper)[0].visited).toBeUndefined();
    expect(emitted(wrapper)[1].visited).toBe(true);
    await wrapper.setProps({ modelValue: emitted(wrapper) });
    input.vm.$emit("update:modelValue", "");
    expect(emitted(wrapper)[1]).toMatchObject({ value: "", visited: false });
    wrapper.unmount();
  });

  it("shows a message only under the value box of its own term", () => {
    const wrapper = mountEditor([undefined, raw("bad")]);
    const inputs = wrapper.findAllComponents(OInput);
    expect(inputs[0].props("error")).toBe(false);
    expect(inputs[1].props()).toMatchObject({ error: true, errorMessage: "bad" });
    wrapper.unmount();
  });
});
