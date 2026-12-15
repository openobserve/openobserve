import { describe, expect, it } from "vitest";
import { MATCHED_ROW_CAP, rankMatches } from "./pageRanking";

const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
const row = (
  id: string,
  name: string,
  extra: { leaf?: string; keywords?: string[]; sections?: string[]; table?: boolean } = {},
) => ({
  id,
  name,
  ...extra,
});
const ranked = (items: ReturnType<typeof row>[], query: string) =>
  rankMatches(items, query, fold).map((item) => item.id);

describe("rankMatches", () => {
  it("returns every row in its own order for an empty query", () => {
    const items = [row("b:", "B"), row("a:", "A")];
    expect(ranked(items, "  ")).toEqual(["b:", "a:"]);
  });

  it("orders exact, prefix, word start, substring, then keywords and id", () => {
    const items = [
      row("kw:", "Zeta", { keywords: ["alert"] }),
      row("sub:", "Reliability › Disalertable"),
      row("word:", "Reliability › All alerts"),
      row("prefix:", "Alerts › Scheduled"),
      row("exact:", "Reliability › Alert", { leaf: "Alert" }),
      row("idonly:", "Nothing", {}),
    ];
    expect(ranked([...items, row("alert:id", "Other")], "alert")).toEqual([
      "exact:",
      "prefix:",
      "word:",
      "sub:",
      "kw:",
      "alert:id",
    ]);
  });

  it("ranks a child name above a page that only shares the parent's name", () => {
    const items = [
      row("settings:", "Settings › Cipher Keys", { leaf: "Cipher Keys" }),
      row("quota:", "IAM › Quotas", { leaf: "Quotas" }),
      row("sets:", "Reliability › Settings", { leaf: "Settings" }),
    ];
    expect(ranked(items, "settings")).toEqual(["sets:", "settings:"]);
    expect(ranked(items, "quotas")).toEqual(["quota:"]);
  });

  it("puts a section's rail row ahead of its table rows and of a table row's same-named leaf", () => {
    const items = [
      row("list:", "Reliability › All Alerts", { leaf: "All Alerts", sections: ["Alerts"] }),
      row("calib:", "Alert Calibration › Settings", { leaf: "Settings", table: true }),
      row("tab:", "Alerts › Scheduled", { leaf: "Scheduled", sections: ["Alerts"], table: true }),
    ];
    expect(ranked(items, "alerts")).toEqual(["list:", "tab:"]);
    expect(ranked(items, "settings")).toEqual(["calib:"]);
  });

  it("ranks an exact leaf on a table row no better than a prefix, in table order", () => {
    const items = [
      row("pre:", "Reports › Settings page", { leaf: "Settings page", table: true }),
      row("leaf:", "Fleet › Settings", { leaf: "Settings", table: true }),
    ];
    expect(ranked(items, "settings")).toEqual(["pre:", "leaf:"]);
  });

  it("keeps table order within a tier", () => {
    const items = ["c", "a", "b"].map((letter) => row(`${letter}:`, `Settings › ${letter}`));
    expect(ranked(items, "settings")).toEqual(["c:", "a:", "b:"]);
  });

  it("matches several words in any order and ignores accents and case", () => {
    const items = [row("k:", "Settings › Cipher Keys"), row("o:", "Données")];
    expect(ranked(items, "keys cipher")).toEqual(["k:"]);
    expect(ranked(items, "donnees")).toEqual(["o:"]);
  });

  it("drops rows that match nowhere", () => {
    expect(ranked([row("a:", "Alpha")], "zzz")).toEqual([]);
  });

  it("caps a typed list at eight rows", () => {
    expect(MATCHED_ROW_CAP).toBe(8);
  });
});
