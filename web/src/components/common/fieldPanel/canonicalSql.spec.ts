// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { canonicalSql } from "./canonicalSql";

const parser = new Parser();
const of = (where: string) => canonicalSql(parser.astify(`SELECT * FROM "s" WHERE ${where}`));

describe("canonicalSql", () => {
  it.each([
    ["spacing", "level='a'   AND code=1", "level = 'a' AND code = 1"],
    ["and/or case", "level='a' and (code=1 or code=2)", "level='a' AND (code=1 OR code=2)"],
    ["wrapping parentheses", "level='a' AND code=1", "((level='a') AND (code=1))"],
    ["grouped conjuncts", "(a=1 AND b=2) AND c=3", "a=1 AND (b=2 AND c=3)"],
    ["parentheses AND already implies", "a=1 OR (b=2 AND c=3)", "a=1 OR b=2 AND c=3"],
    ["a wrapped OR", "(a=1 OR b=2)", "a=1 OR b=2"],
    ["a quoted plain name", `"level"='a'`, "level='a'"],
  ])("reads the same query through %s", (_label, a, b) => {
    expect(of(a)).toBe(of(b));
  });

  it.each([
    ["spaces in a literal", "level='a  b'", "level='a b'"],
    ["case in a literal", "level='A and b'", "level='A AND b'"],
    ["parentheses that change the meaning", "(a=1 OR b=2) AND c=3", "a=1 OR b=2 AND c=3"],
    ["arithmetic grouping", "(a + 1) * 2 = 4", "a + 1 * 2 = 4"],
    ["a quoted mixed-case name", `"Level"='a'`, "level='a'"],
    ["long numbers", "a=12345678901234567890", "a=12345678901234567891"],
    ["a null test", "a IS NULL", "a IS NOT NULL"],
  ])("tells two queries apart by %s", (_label, a, b) => {
    expect(of(a)).not.toBe(of(b));
  });
});
