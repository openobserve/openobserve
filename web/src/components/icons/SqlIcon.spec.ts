import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import SqlIcon from "@/components/icons/SqlIcon.vue";

describe("SqlIcon.vue", () => {
  it("draws the box and letters in the current text color so it follows the theme", () => {
    const svg = mount(SqlIcon).find("svg");
    expect(svg.attributes("stroke")).toBe("currentColor");
    expect(svg.attributes("fill")).toBe("none");
    expect(svg.attributes("aria-hidden")).toBe("true");
    expect(svg.findAll("path")).toHaveLength(2);
  });
});
