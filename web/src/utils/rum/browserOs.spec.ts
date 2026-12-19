import { describe, it, expect } from "vitest";
import { browserOsLabel } from "./browserOs";

describe("browserOsLabel", () => {
  it.each([
    ["Chrome", "Mac OS X", "Chrome, Mac OS X"],
    ["Chrome", "", "Chrome"],
    ["Chrome", null, "Chrome"],
    ["", "Mac OS X", "Mac OS X"],
    [undefined, "Mac OS X", "Mac OS X"],
    ["", "", "Unknown"],
    [null, undefined, "Unknown"],
  ])("%s + %s reads %s", (browser, os, expected) => {
    expect(browserOsLabel(browser, os, "Unknown")).toBe(expected);
  });
});
