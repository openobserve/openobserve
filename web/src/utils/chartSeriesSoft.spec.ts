import { afterEach, describe, expect, it } from "vitest";
import { chartSeriesSoft } from "@/utils/chartTheme";

const root = document.documentElement;

afterEach(() => {
  root.classList.remove("dark");
  root.style.removeProperty("--color-accent");
});

describe("chartSeriesSoft", () => {
  it("lightens the theme accent on a light canvas", () => {
    root.style.setProperty("--color-accent", "#4d58cb");
    expect(chartSeriesSoft()).toBe("#7a82d8");
  });

  it("keeps the accent as-is on a dark canvas", () => {
    root.classList.add("dark");
    root.style.setProperty("--color-accent", "#8c92e6");
    expect(chartSeriesSoft()).toBe("#8c92e6");
  });

  it("passes a non-hex accent through unchanged", () => {
    root.style.setProperty("--color-accent", "rgb(77, 88, 203)");
    expect(chartSeriesSoft()).toBe("rgb(77, 88, 203)");
  });
});
