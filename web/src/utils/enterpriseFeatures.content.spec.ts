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

// Every gated feature must carry the content its own page renders; a new gate without it fails here and in type-check.

import { describe, it, expect } from "vitest";
import { FEATURE_ILLUSTRATIONS, FEATURE_PREVIEWS } from "@/utils/featurePreviews";
import enLocale from "@/locales/languages/en-US.json";
import {
  ALL_FEATURE_KEYS,
  featureBlogUrl,
  featureDocsUrl,
  getFeatureContent,
  getSiblingFeatureKeys,
  lockedFeatureKeys,
  offeredFeatureKeys,
  checkFeatureAccess,
  FEATURE_CATEGORIES,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";

const resolveKey = (key: string): unknown =>
  key.split(".").reduce<any>((node, part) => (node == null ? node : node[part]), enLocale);

const DOCS_PATH = /^[a-z0-9][a-z0-9-/]*\/$/;

describe("enterprise feature content registry", () => {
  it("covers every gated key", () => {
    expect(ALL_FEATURE_KEYS.length).toBeGreaterThan(0);
    for (const key of ALL_FEATURE_KEYS) {
      expect(getFeatureContent(key).key).toBe(key);
    }
  });

  it.each(ALL_FEATURE_KEYS)("%s has a category and a resolvable label and pitch", (key) => {
    const content = getFeatureContent(key);
    expect(FEATURE_CATEGORIES).toContain(content.category);
    expect(typeof resolveKey(content.labelKey)).toBe("string");
    expect(typeof resolveKey(content.pitchKey)).toBe("string");
    expect(content.icon).toBeTruthy();
  });

  it.each(ALL_FEATURE_KEYS)("%s has three resolvable benefit lines", (key) => {
    const { benefitKeys } = getFeatureContent(key);
    expect(benefitKeys).toHaveLength(3);
    for (const benefit of benefitKeys) {
      expect(typeof resolveKey(benefit)).toBe("string");
      expect((resolveKey(benefit) as string).length).toBeGreaterThan(0);
    }
  });

  it.each(ALL_FEATURE_KEYS)("%s docs path is a valid docs URL or absent", (key) => {
    const url = featureDocsUrl(key);
    const { docsUrl } = getFeatureContent(key);
    expect(docsUrl).toBe(url);
    if (!url) return;
    expect(url.startsWith("https://openobserve.ai/docs/")).toBe(true);
    expect(url.slice("https://openobserve.ai/docs/".length)).toMatch(DOCS_PATH);
    expect(url).not.toContain("o2.ws");
  });

  it.each(ALL_FEATURE_KEYS)("%s blog path is a valid blog URL or absent", (key) => {
    const url = featureBlogUrl(key);
    expect(getFeatureContent(key).blogUrl).toBe(url);
    if (!url) return;
    expect(url).toMatch(/^https:\/\/openobserve\.ai\/blog\/[a-z0-9][a-z0-9-]*\/$/);
  });

  it.each(ALL_FEATURE_KEYS)("%s names three benefit icons, defaulting to check", (key) => {
    const { benefitIcons } = getFeatureContent(key);
    expect(benefitIcons).toHaveLength(3);
    for (const icon of benefitIcons) expect(icon).toBeTruthy();
  });

  it("every preview and illustration resolves its locale strings", () => {
    for (const asset of Object.values(FEATURE_PREVIEWS)) {
      expect(typeof resolveKey(asset.altKey)).toBe("string");
    }
    for (const def of Object.values(FEATURE_ILLUSTRATIONS)) {
      expect(typeof resolveKey(def.hintKey)).toBe("string");
      // Components build their accessible name as `<illustration>.label`, beside the hint.
      expect(typeof resolveKey(def.hintKey.replace(/\.hint$/, ".label"))).toBe("string");
      for (const item of def.legend) expect(typeof resolveKey(item.labelKey)).toBe("string");
    }
    for (const key of ALL_FEATURE_KEYS) {
      const { preview, illustration } = getFeatureContent(key);
      if (preview) expect(FEATURE_PREVIEWS).toHaveProperty(preview);
      if (illustration) expect(FEATURE_ILLUSTRATIONS).toHaveProperty(illustration);
    }
  });

  it("builds chips from maturity and high availability", () => {
    expect(getFeatureContent("incidents").chips).toEqual(["enterprise", "beta", "ha"]);
    expect(getFeatureContent("cipherKeys").chips).toEqual(["enterprise"]);
  });

  it("lists siblings of the same category, never itself, at most six", () => {
    for (const key of ALL_FEATURE_KEYS) {
      const siblings = getSiblingFeatureKeys(key);
      expect(siblings).not.toContain(key);
      expect(siblings.length).toBeLessThanOrEqual(6);
      for (const sibling of siblings) {
        expect(getFeatureContent(sibling).category).toBe(getFeatureContent(key).category);
      }
    }
  });

  it("every feature has its own pitch key", () => {
    const pitchKeys = ALL_FEATURE_KEYS.map((key) => getFeatureContent(key).pitchKey);
    expect(new Set(pitchKeys).size).toBe(pitchKeys.length);
  });

  describe("showcase features", () => {
    const SHOWCASE: FeatureKey[] = [
      "federatedSearch",
      "auditTrail",
      "metricsDownsampling",
      "sreAgent",
    ];

    it("lists the Enterprise features that have no in-app lock", () => {
      const flagged = ALL_FEATURE_KEYS.filter((key) => getFeatureContent(key).showcase);
      expect(flagged.sort()).toEqual([...SHOWCASE].sort());
    });

    it.each(SHOWCASE)("%s is locked on open source and open on Enterprise", (key) => {
      const oss = { isEnterprise: false, isCloud: false, rbac: true };
      expect(checkFeatureAccess(key, oss).allowed).toBe(false);
      expect(checkFeatureAccess(key, { ...oss, isEnterprise: true }).allowed).toBe(true);
    });
  });

  describe("offeredFeatureKeys", () => {
    it("lists every feature on open source and on Enterprise, allowed or not", () => {
      for (const isEnterprise of [false, true]) {
        const keys = offeredFeatureKeys({ isEnterprise, isCloud: false, rbac: true });
        expect(keys).toEqual(ALL_FEATURE_KEYS);
      }
    });

    it("leaves out only the self-hosted-only features on Cloud, including Cloud on Enterprise", () => {
      for (const isEnterprise of [false, true]) {
        const keys = offeredFeatureKeys({ isEnterprise, isCloud: true, rbac: true });
        expect(keys).toEqual(ALL_FEATURE_KEYS.filter((key) => getFeatureContent(key).cloudOffered));
        expect(keys).not.toContain("cipherKeys");
        expect(keys).toContain("incidents");
      }
    });
  });

  describe("lockedFeatureKeys", () => {
    const oss = { isEnterprise: false, isCloud: false, rbac: true };

    it("leaves out features the build already allows", () => {
      const keys = lockedFeatureKeys(oss);
      expect(keys).not.toContain("nodes");
      expect(keys).toContain("incidents");
    });

    it("is empty on a licensed Enterprise build with RBAC on", () => {
      expect(lockedFeatureKeys({ isEnterprise: true, isCloud: false, rbac: true })).toEqual([]);
    });

    it("keeps RBAC when an Enterprise build has it switched off", () => {
      expect(lockedFeatureKeys({ isEnterprise: true, isCloud: false, rbac: false })).toEqual([
        "rbac",
      ]);
    });

    it("leaves out features a pure Cloud build never offers", () => {
      const keys = lockedFeatureKeys({ isEnterprise: false, isCloud: true, rbac: true });
      expect(keys).not.toContain("cipherKeys");
    });
  });
});
