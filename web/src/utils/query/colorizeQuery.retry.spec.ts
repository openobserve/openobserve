// Copyright 2026 OpenObserve Inc.

import { expect, it, vi } from "vitest";

const loadPromqlLanguage = vi.hoisted(() => vi.fn());

vi.mock("monaco-editor/esm/vs/editor/editor.api", () => ({
  editor: {
    colorize: vi.fn().mockResolvedValue(""),
    tokenize: () => [[{ offset: 0, type: "", language: "sql" }]],
  },
  languages: {
    register: vi.fn(),
    setMonarchTokensProvider: vi.fn(),
    setLanguageConfiguration: vi.fn(),
  },
}));
vi.mock("monaco-editor/esm/vs/editor/editor.all.js", () => ({}));
vi.mock("monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js", () => ({}));
vi.mock("@/utils/query/promqlLanguageDefinition", () => ({ loadPromqlLanguage }));

import { colorizeQuery } from "./colorizeQuery";

it("loads the languages again after a failed load", async () => {
  loadPromqlLanguage.mockRejectedValueOnce(new Error("chunk failed"));
  await expect(colorizeQuery("select 1", "sql")).rejects.toThrow("chunk failed");

  loadPromqlLanguage.mockResolvedValue({ language: {}, languageConfiguration: {} });
  expect(await colorizeQuery("select 1", "sql")).toContain("select 1");
});
