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

import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import type { SignInDomain } from "@/services/signInMethods";
import type { TranslateFn } from "@/types/i18n";
import { busiestDomain, domainTiles, filterFor, nameList } from "./signInMethodsView";

const t = i18n.global.t as unknown as TranslateFn;

const domain = (byMethod: [string, number, number][], extra: Partial<SignInDomain> = {}) =>
  ({
    domain: "acme.io",
    state: "verified",
    verified_via: "dns",
    domain_method: null,
    counts: {
      people: byMethod.reduce((n, [, people]) => Math.max(n, people), 0),
      by_method: byMethod.map(([id, people, only]) => ({ id, name: id, people, only })),
      no_method: 0,
      refused: 0,
    },
    ...extra,
  }) as SignInDomain;

describe("domainTiles", () => {
  it.each([
    ["nobody yet", domain([]), ["people", "refused"]],
    ["one method", domain([["okta", 1, 1]]), ["people", "method:okta", "refused"]],
    [
      "five methods fold past three",
      domain([
        ["okta", 9, 8],
        ["google", 5, 1],
        ["github", 3, 0],
        ["ldap", 2, 0],
        ["saml", 1, 0],
      ]),
      ["people", "method:okta", "method:google", "method:github", "other", "refused"],
    ],
    [
      "stragglers on another method than the domain's, and people with none",
      domain(
        [
          ["okta", 470, 0],
          ["google", 500, 30],
        ],
        { domain_method: { id: "okta", name: "Okta" } },
      ),
      ["people", "method:okta", "method:google", "only:google", "refused"],
    ],
  ])("%s", (_name, input, keys) => {
    expect(domainTiles(t, input).map((tile) => tile.key)).toEqual(keys);
  });

  it("counts people in the singular and plural without changing the tile set", () => {
    const one = domainTiles(t, domain([["okta", 1, 1]]))[0];
    const many = domainTiles(t, domain([["okta", 2, 2]]))[0];
    expect(one.label).not.toEqual(many.label);
    expect([one.value, many.value]).toEqual(["1", "2"]);
  });
});

describe("nameList", () => {
  it.each([
    [["Ana"], 1, ["Ana"], false],
    [["Ana", "Ben", "Cy"], 3, ["Ana", "Ben", "Cy"], false],
    [["Ana", "Ben", "Cy"], 30, ["Ana", "Ben", "Cy"], true],
  ])("names %j of %i", (names, total, shown, more) => {
    const text = String(nameList(t, names, total, "en-US"));
    for (const name of shown) expect(text).toContain(name);
    expect(text.includes(String(total - 3))).toBe(more);
  });
});

describe("filterFor", () => {
  it.each([
    [null, {}],
    ["method:okta", { method: "okta" }],
    ["only:google", { method: "google", state: "only" }],
    ["none", { state: "none" }],
    ["retired", { state: "retired" }],
  ])("%s", (key, want) => {
    expect(filterFor(key)).toEqual(want);
  });
});

describe("busiestDomain", () => {
  const d = (domain: string, people: number) =>
    ({ domain, counts: { people } }) as unknown as SignInDomain;
  it.each([
    ["none", [], null],
    ["root's empty domain sorts first", [d("example.com", 0), d("x.io", 5)], "x.io"],
    ["a tie keeps the first", [d("a.io", 2), d("b.io", 2)], "a.io"],
  ])("%s", (_, domains, want) => {
    expect(busiestDomain(domains)?.domain ?? null).toBe(want);
  });
});
