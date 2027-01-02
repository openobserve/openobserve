import { describe, expect, it } from "vitest";
import { tooltipText } from "@/test/unit/helpers/tooltipText";
import { tooltipRow, tooltipValueStart } from "./tooltipRow";

const cellsOf = (html: string) => {
  const box = document.createElement("div");
  box.innerHTML = html;
  return [...box.querySelector("span.inline-flex")!.children] as HTMLElement[];
};

describe("tooltipRow", () => {
  it("keeps the value in its own last column, beside a name that may wrap", () => {
    const [marker, name, value] = cellsOf(
      tooltipRow({ marker: "<i></i>", name: "a very long series name", value: "0.8123" }),
    );
    expect(marker.innerHTML).toBe("<i></i>");
    expect(name.textContent).toBe("a very long series name");
    expect(name.className).toContain("min-w-0");
    expect(value.textContent).toBe("0.8123");
    expect(value.className).toContain("shrink-0");
    expect(value.className).toContain("whitespace-nowrap");
  });

  it("leaves out the mark of a row that has none", () => {
    expect(cellsOf(tooltipRow({ name: "Total", value: 5 })).map((c) => c.textContent)).toEqual([
      "Total",
      "5",
    ]);
  });

  it("escapes the name and the value", () => {
    const html = tooltipRow({ name: "<img src=x onerror=alert(1)>", value: "<b>1</b>" });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
  });

  it("bolds a strong row, and joins with <br/> into one line per row", () => {
    const html = [
      tooltipRow({ name: "a", value: 1, strong: true }),
      tooltipRow({ name: "b", value: 2 }),
    ].join("<br/>");
    expect(tooltipText(html)).toBe("<strong>a : 1</strong><br/>b : 2");
  });

  it("starts its value the way note writers look for it", () => {
    expect(tooltipRow({ name: "a", value: "1 ms" })).toContain(tooltipValueStart("1 ms"));
  });
});
