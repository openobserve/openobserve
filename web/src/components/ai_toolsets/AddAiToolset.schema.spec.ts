// Copyright 2026 OpenObserve Inc.

import { describe, it, expect } from "vitest";
import { aiToolsetNameRegex } from "./AddAiToolset.schema";

describe("AddAiToolset.schema", () => {
  describe("name (required; normalized form and max 64 on create)", () => {
    it("rejects names that normalization would change", () => {
      for (const name of [
        "bad name",
        "has/slash",
        "dot.dot",
        "Upper",
        "under_score",
        "-lead",
        "trail-",
        "dou--ble",
      ]) {
        expect(aiToolsetNameRegex.test(name)).toBe(false);
      }
    });

    it("accepts lowercase letters, digits and single inner hyphens", () => {
      expect(aiToolsetNameRegex.test("datadog-prod-2")).toBe(true);
    });
  });
});
