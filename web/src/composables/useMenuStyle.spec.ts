import { beforeEach, describe, expect, it, vi } from "vitest";

describe("useMenuStyle", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });

  it("defaults to the modern menu", async () => {
    const { useMenuStyle } = await import("./useMenuStyle");
    expect(useMenuStyle().menuStyle.value).toBe("modern");
  });

  it("restores a stored classic choice", async () => {
    localStorage.setItem("o2-menu-style", "classic");
    const { useMenuStyle } = await import("./useMenuStyle");
    expect(useMenuStyle().menuStyle.value).toBe("classic");
  });

  it("ignores an unknown stored value", async () => {
    localStorage.setItem("o2-menu-style", "sideways");
    const { useMenuStyle } = await import("./useMenuStyle");
    expect(useMenuStyle().menuStyle.value).toBe("modern");
  });

  it("toggles and persists the choice", async () => {
    const { useMenuStyle } = await import("./useMenuStyle");
    const { menuStyle, toggleMenuStyle } = useMenuStyle();
    toggleMenuStyle();
    expect(menuStyle.value).toBe("classic");
    expect(localStorage.getItem("o2-menu-style")).toBe("classic");
    toggleMenuStyle();
    expect(menuStyle.value).toBe("modern");
    expect(localStorage.getItem("o2-menu-style")).toBe("modern");
  });
});
