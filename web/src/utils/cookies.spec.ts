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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { getLanguage, setLanguage } from "./cookies";

import Cookies from "js-cookie";
import Keys from "../constants/key";

// vi.mock("js-cookie") does not work here: setupTests.ts loads js-cookie before
// this spec runs, so the cached module keeps its real bindings. Spy instead.
describe("Cookie Utilities", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(Cookies, "get").mockReturnValue(undefined as any);
    vi.spyOn(Cookies, "set").mockImplementation(() => undefined);
    vi.spyOn(Cookies, "remove").mockImplementation(() => undefined);
  });

  describe("getLanguage", () => {
    it("should get language from cookies", () => {
      const mockLanguage = "en";
      (Cookies.get as any).mockReturnValue(mockLanguage);

      const result = getLanguage();

      expect(Cookies.get).toHaveBeenCalledWith(Keys.languageKey);
      expect(result).toBe(mockLanguage);
    });

    it("should return undefined when language is not set", () => {
      (Cookies.get as any).mockReturnValue(undefined);

      const result = getLanguage();

      expect(Cookies.get).toHaveBeenCalledWith(Keys.languageKey);
      expect(result).toBeUndefined();
    });

    it("should handle different language codes", () => {
      const languages = ["en", "es", "fr", "de", "zh"];

      languages.forEach((lang) => {
        (Cookies.get as any).mockReturnValue(lang);
        const result = getLanguage();
        expect(result).toBe(lang);
      });

      expect(Cookies.get).toHaveBeenCalledTimes(languages.length);
    });
  });

  describe("setLanguage", () => {
    it("should set language in cookies", () => {
      const language = "en";

      setLanguage(language);

      expect(Cookies.set).toHaveBeenCalledWith(Keys.languageKey, language, {
        path: "/",
        expires: 400,
      });
    });

    it("should handle different language codes", () => {
      const languages = ["en", "es", "fr", "de", "zh"];

      languages.forEach((lang) => {
        setLanguage(lang);
        expect(Cookies.set).toHaveBeenCalledWith(Keys.languageKey, lang, {
          path: "/",
          expires: 400,
        });
      });

      expect(Cookies.set).toHaveBeenCalledTimes(languages.length);
    });

    it("should handle empty string language", () => {
      const language = "";

      setLanguage(language);

      expect(Cookies.set).toHaveBeenCalledWith(Keys.languageKey, language, {
        path: "/",
        expires: 400,
      });
    });
  });

  describe("Integration tests", () => {
    it("should handle get/set cycles for language", () => {
      const language = "es";
      (Cookies.get as any).mockReturnValue(language);

      setLanguage(language);
      const result = getLanguage();

      expect(Cookies.set).toHaveBeenCalledWith(Keys.languageKey, language, {
        path: "/",
        expires: 400,
      });
      expect(Cookies.get).toHaveBeenCalledWith(Keys.languageKey);
      expect(result).toBe(language);
    });
  });
});
