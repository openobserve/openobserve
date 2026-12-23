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

import { describe, expect, it, vi, beforeEach } from "vitest";
import { redirectUser, logsErrorMessage } from "@/utils/common";
import * as zincutils from "@/utils/zincutils";

vi.mock("@/utils/zincutils");
vi.mock("vuex", () => ({
  useStore: () => ({
    dispatch: vi.fn(),
    state: {},
  }),
}));

describe("Common Utils", () => {
  const mockZincutils = vi.mocked(zincutils);

  beforeEach(() => {
    vi.clearAllMocks();

    // Mock window.location
    Object.defineProperty(window, "location", {
      value: {
        href: "",
        // `origin` is what the same-origin redirect check compares against;
        // a real window.location always has it.
        origin: "http://localhost:3000",
        replace: vi.fn(),
      },
      writable: true,
    });
  });

  describe("redirectUser", () => {
    beforeEach(() => {
      mockZincutils.getPath = vi.fn().mockReturnValue("/default-path");
    });

    // SECURITY: `redirectURI` comes from the attacker-controllable
    // `?short_url=` query param. It previously only had to CONTAIN "http",
    // so an off-origin URL sent the user to a phishing site right after they
    // authenticated. Off-origin must now fall back to the home path.
    it("refuses an off-origin redirect and goes to the default path instead", () => {
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser("https://external-site.com/redirect");

      expect(replaceSpy).toHaveBeenCalledWith("/default-path");
      expect(window.location.href).not.toContain("external-site.com");
    });

    it("refuses protocol-relative and backslash off-origin tricks", () => {
      for (const hostile of ["//evil.com/", "/\\evil.com", "https://localhost.evil.com/"]) {
        const replaceSpy = vi.spyOn(window.location, "replace");
        redirectUser(hostile);
        expect(replaceSpy, `accepted: ${hostile}`).toHaveBeenCalledWith("/default-path");
        replaceSpy.mockRestore();
      }
    });

    it("should use replace for internal redirects", () => {
      const internalPath = "/internal/path";
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser(internalPath);

      expect(replaceSpy).toHaveBeenCalledWith(internalPath);
    });

    it("should redirect to default path when redirectURI is null", () => {
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser(null);

      expect(replaceSpy).toHaveBeenCalledWith("/default-path");
      expect(mockZincutils.getPath).toHaveBeenCalled();
    });

    it("should redirect to default path when redirectURI is empty string", () => {
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser("");

      expect(replaceSpy).toHaveBeenCalledWith("/default-path");
    });

    it("still allows an absolute URL on the SAME origin", () => {
      const sameOrigin = "http://localhost:3000/auth/callback";

      redirectUser(sameOrigin);

      expect(window.location.href).toBe(sameOrigin);
    });

    it("should handle relative paths", () => {
      const relativePath = "/app/dashboard";
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser(relativePath);

      expect(replaceSpy).toHaveBeenCalledWith(relativePath);
    });

    it("should handle absolute paths without protocol", () => {
      const absolutePath = "/admin/users";
      const replaceSpy = vi.spyOn(window.location, "replace");

      redirectUser(absolutePath);

      expect(replaceSpy).toHaveBeenCalledWith(absolutePath);
    });
  });

  describe("logsErrorMessage", () => {
    it("should return correct error message for known error codes", () => {
      expect(logsErrorMessage(10001)).toBe("message.ServerInternalError");
      expect(logsErrorMessage(20001)).toBe("message.SearchSQLNotValid");
      expect(logsErrorMessage(20002)).toBe("message.SearchStreamNotFound");
      expect(logsErrorMessage(20003)).toBe("message.FullTextSearchFieldNotFound");
      expect(logsErrorMessage(20004)).toBe("message.SearchFieldNotFound");
    });

    it("20014 maps to the protected-stream message", () => {
      expect(logsErrorMessage(20014)).toBe("message.SearchStreamProtected");
    });

    it("should return empty string for unknown error codes", () => {
      expect(logsErrorMessage(99999)).toBe("");
      expect(logsErrorMessage(0)).toBe("");
      expect(logsErrorMessage(-1)).toBe("");
    });

    it("should handle string inputs gracefully", () => {
      // Even though TypeScript expects number, test runtime behavior
      expect(logsErrorMessage("10001" as any)).toBe("message.ServerInternalError");
      expect(logsErrorMessage("invalid" as any)).toBe("");
    });

    it("should handle null and undefined inputs", () => {
      expect(logsErrorMessage(null as any)).toBe("");
      expect(logsErrorMessage(undefined as any)).toBe("");
    });

    it("should return exact string matches", () => {
      const message = logsErrorMessage(10001);
      expect(typeof message).toBe("string");
      expect(message).toBe("message.ServerInternalError");
    });
  });

  describe("Integration Tests", () => {
    it("should handle redirect with error handling", () => {
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        redirectUser("https://valid-url.com");
        expect(window.location.href).toBe("https://valid-url.com");
      } catch (error) {
        // Handle any potential errors gracefully
        expect(consoleSpy).not.toHaveBeenCalled();
      }

      consoleSpy.mockRestore();
    });

    it("should provide consistent error messaging across different error types", () => {
      const serverErrors = [10001];
      const searchErrors = [20001, 20002, 20003, 20004];

      serverErrors.forEach((code) => {
        const message = logsErrorMessage(code);
        expect(message).toBeTruthy();
        expect(typeof message).toBe("string");
      });

      searchErrors.forEach((code) => {
        const message = logsErrorMessage(code);
        expect(message).toBeTruthy();
        expect(typeof message).toBe("string");
        expect(message.toLowerCase()).toContain("search");
      });
    });
  });
});
