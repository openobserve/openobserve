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

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "false", isCloud: "false" },
}));

import config from "@/aws-exports";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import type { FeatureStates } from "@/utils/featureGate";
import enLocale from "@/locales/languages/en-US.json";
import {
  lockedMessage,
  checkFeatureAccess,
  buildFeatureGateContext,
  isFeatureKey,
  withFeatureGate,
  cipherKeysEnabled,
  featureBlogUrl,
  FEATURE_BLOG_BASE_URL,
  getFeatureContent,
  isHidingEnterpriseFeatures,
  useHidingEnterpriseFeatures,
  withoutLockedFeatures,
  lockedFeatureKeys,
  featureLockedLocation,
} from "@/utils/enterpriseFeatures";

describe("enterpriseFeatures", () => {
  beforeEach(() => {
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  describe("featureBlogUrl", () => {
    it("joins the blog base and the path, or is undefined without one", () => {
      expect(FEATURE_BLOG_BASE_URL).toBe("https://openobserve.ai/blog/");
      expect(featureBlogUrl("incidents")).toBe("https://openobserve.ai/blog/incident-correlation/");
      expect(featureBlogUrl("cipherKeys")).toBeUndefined();
      expect(getFeatureContent("cipherKeys").blogUrl).toBeUndefined();
    });
  });

  describe("buildFeatureGateContext", () => {
    it("reads isEnterprise/isCloud from config as strict string comparisons", () => {
      config.isEnterprise = "true";
      expect(buildFeatureGateContext().isEnterprise).toBe(true);
      expect(buildFeatureGateContext().isCloud).toBe(false);
    });

    it("reads rbac from the given zoConfig-shaped object, defaulting open when not yet loaded", () => {
      expect(buildFeatureGateContext({ rbac_enabled: true }).rbac).toBe(true);
      expect(buildFeatureGateContext({ rbac_enabled: false }).rbac).toBe(false);
      expect(buildFeatureGateContext(undefined).rbac).toBe(true);
      expect(buildFeatureGateContext(null).rbac).toBe(true);
      expect(buildFeatureGateContext({}).rbac).toBe(true);
    });
  });

  describe("checkFeatureAccess — isEnterprise-only keys", () => {
    it("locks an enterprise-only feature in OSS, with its pitch as the message", () => {
      const ctx = buildFeatureGateContext();
      const result = checkFeatureAccess("cipherKeys", ctx);
      expect(result.allowed).toBe(false);
      expect(result.message).toBe(enLocale.enterpriseFeature.pitch.cipherKeys);
    });

    it("unlocks an enterprise-only feature in a self-hosted enterprise build", () => {
      config.isEnterprise = "true";
      const result = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
      expect(result.allowed).toBe(true);
      expect(result.message).toBe("");
    });

    it("does NOT unlock an enterprise-only feature in a pure cloud build", () => {
      config.isCloud = "true";
      const result = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
      expect(result.allowed).toBe(false);
    });

    // Cloud never offers this batch at all — a self-hosted admin's own node/
    // cipher-key/license management has no Cloud equivalent to "upgrade"
    // into, so pure Cloud must hide it entirely rather than show a false
    // upsell. Service Graph is the same shape, covered below via `cloudOffers`.
    it.each(["cipherKeys", "enterprise", "nodes", "license"] as const)(
      "hides %s entirely (not locked) on a pure cloud build",
      (key) => {
        config.isCloud = "true";
        const result = checkFeatureAccess(key, buildFeatureGateContext());
        expect(result.allowed).toBe(false);
        expect(result.visible).toBe(false);
        expect(result.message).toBe("");
      },
    );

    it("stays visible-but-locked on OSS (not hidden) — only pure Cloud hides it", () => {
      const result = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
      expect(result.allowed).toBe(false);
      expect(result.visible).toBe(true);
      expect(result.message).not.toBe("");
    });

    // Self-hosted but not enterprise-only: OSS clusters too, and the node API answers there.
    it("unlocks nodes in an OSS build", () => {
      const result = checkFeatureAccess("nodes", buildFeatureGateContext());
      expect(result.allowed).toBe(true);
      expect(result.visible).toBe(true);
    });

    it("is visible (not hidden) on an enterprise+cloud hybrid build", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const result = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
      expect(result.allowed).toBe(true);
      expect(result.visible).toBe(true);
    });
  });

  describe("checkFeatureAccess — isEnterprise-or-isCloud keys", () => {
    it.each(["incidents", "workflows", "oncall"] as const)("locks %s in OSS", (key) => {
      expect(checkFeatureAccess(key, buildFeatureGateContext()).allowed).toBe(false);
    });

    it("unlocks workflows in a pure cloud build", () => {
      config.isCloud = "true";
      expect(checkFeatureAccess("workflows", buildFeatureGateContext()).allowed).toBe(true);
    });

    it("unlocks workflows in a self-hosted enterprise build", () => {
      config.isEnterprise = "true";
      expect(checkFeatureAccess("workflows", buildFeatureGateContext()).allowed).toBe(true);
    });

    // Cloud DOES offer these (the predicate includes isCloud), so locked
    // never implies "pure cloud with nothing to offer" here — always
    // visible, unlike the isEnterprise-only batch above.
    it.each(["incidents", "workflows", "oncall", "rbac"] as const)(
      "stays visible when locked in OSS (%s)",
      (key) => {
        const result = checkFeatureAccess(key, buildFeatureGateContext({ rbac_enabled: true }));
        expect(result.allowed).toBe(false);
        expect(result.visible).toBe(true);
      },
    );
  });

  describe("checkFeatureAccess — rbac", () => {
    it("locks rbac in OSS even when the backend flag is on", () => {
      const ctx = buildFeatureGateContext({ rbac_enabled: true });
      expect(checkFeatureAccess("rbac", ctx).allowed).toBe(false);
    });

    it("locks rbac in an enterprise build when the backend flag is off", () => {
      config.isEnterprise = "true";
      const ctx = buildFeatureGateContext({ rbac_enabled: false });
      expect(checkFeatureAccess("rbac", ctx).allowed).toBe(false);
    });

    it("unlocks rbac only when the edition allows it AND the backend flag is on", () => {
      config.isEnterprise = "true";
      const ctx = buildFeatureGateContext({ rbac_enabled: true });
      expect(checkFeatureAccess("rbac", ctx).allowed).toBe(true);
    });

    // N1 regression: zoConfig is still {} on a cold load/refresh — this must
    // NOT bounce a real Enterprise/Cloud user with RBAC on to the locked page.
    it("unlocks rbac in an enterprise build when the backend flag hasn't loaded yet", () => {
      config.isEnterprise = "true";
      expect(checkFeatureAccess("rbac", buildFeatureGateContext({})).allowed).toBe(true);
      expect(checkFeatureAccess("rbac", buildFeatureGateContext(undefined)).allowed).toBe(true);
    });

    it("marks the upgrade CTA irrelevant when the edition already supports RBAC but the toggle is off", () => {
      config.isEnterprise = "true";
      const result = checkFeatureAccess("rbac", buildFeatureGateContext({ rbac_enabled: false }));
      expect(result.allowed).toBe(false);
      expect(result.ctaRelevant).toBe(false);
    });

    it("keeps the upgrade CTA relevant when OSS is the reason rbac is locked", () => {
      const result = checkFeatureAccess("rbac", buildFeatureGateContext({ rbac_enabled: true }));
      expect(result.allowed).toBe(false);
      expect(result.ctaRelevant).toBe(true);
    });
  });

  describe("withFeatureGate", () => {
    it("calls the wrapped guard when the feature is allowed", () => {
      config.isEnterprise = "true";
      const guard = vi.fn();
      const next = vi.fn();
      withFeatureGate("cipherKeys", guard)({ query: {} }, {}, next);
      expect(guard).toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });

    it("redirects to the locked page, preserving org_identifier", () => {
      const guard = vi.fn();
      const next = vi.fn();
      const to = { query: { org_identifier: "o1" } };
      withFeatureGate("cipherKeys", guard)(to, {}, next);
      expect(guard).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: {
          feature: "cipherKeys",
          org_identifier: "o1",
        },
      });
    });
  });

  describe("isFeatureKey", () => {
    it("recognizes every registered key", () => {
      expect(isFeatureKey("cipherKeys")).toBe(true);
      expect(isFeatureKey("oncall")).toBe(true);
    });

    it("rejects an unrelated gate string", () => {
      expect(isFeatureKey("databaseMonitoring")).toBe(false);
      expect(isFeatureKey("streamPipelines")).toBe(false);
      expect(isFeatureKey("not-a-real-key")).toBe(false);
    });
  });

  describe("keys gating routes opened by URL", () => {
    const KEYS = [
      "searchInspector",
      "pipelineBackfill",
      "privateLocations",
      "downtimes",
      "alertCalibration",
      "anomalyDetection",
      "semanticGroups",
      "dbmInsights",
    ] as const;

    it.each(KEYS)("locks %s on OSS with a feature-specific pitch", (key) => {
      const access = checkFeatureAccess(key, buildFeatureGateContext());
      expect(access.allowed).toBe(false);
      expect(access.visible).toBe(true);
      expect(access.message).toBe(enLocale.enterpriseFeature.pitch[key]);
    });

    it.each(KEYS)("unlocks %s on an enterprise build", (key) => {
      config.isEnterprise = "true";
      expect(checkFeatureAccess(key, buildFeatureGateContext()).allowed).toBe(true);
    });

    it.each(KEYS)("gives %s its pitch even when the build flags allow it", (key) => {
      config.isEnterprise = "true";
      expect(lockedMessage(key)).toBe(enLocale.enterpriseFeature.pitch[key]);
    });
  });
});

describe("cipherKeysEnabled", () => {
  beforeEach(() => {
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  it("is on only for an enterprise build whose /config says true", () => {
    config.isEnterprise = "true";
    expect(cipherKeysEnabled({ cipher_keys_enabled: true })).toBe(true);
  });

  it.each([[{ cipher_keys_enabled: false }], [{}], [undefined], [null]])(
    "is off on an enterprise build when /config is %j",
    (zoConfig) => {
      config.isEnterprise = "true";
      expect(cipherKeysEnabled(zoConfig)).toBe(false);
    },
  );

  it("is off on OSS even when /config says true", () => {
    expect(cipherKeysEnabled({ cipher_keys_enabled: true })).toBe(false);
  });

  it("is off on a pure cloud build even when /config says true", () => {
    config.isCloud = "true";
    expect(cipherKeysEnabled({ cipher_keys_enabled: true })).toBe(false);
  });
});

describe("hiding Enterprise features", () => {
  const edition = (isEnterprise: boolean, isCloud: boolean) => {
    config.isEnterprise = String(isEnterprise);
    config.isCloud = String(isCloud);
  };

  beforeEach(() => {
    localStorage.clear();
    edition(false, false);
    useHideEnterpriseFeatures().setHidden(false);
  });

  it.each([
    ["OSS, flag off", false, false, false, false, true],
    ["OSS, flag on", true, false, false, false, false],
    ["Enterprise, flag on", true, true, false, true, true],
    ["Cloud, flag on", true, false, true, true, true],
  ])(
    "checkFeatureAccess(workflows) on %s",
    (_name, hidden, isEnterprise, isCloud, allowed, visible) => {
      useHideEnterpriseFeatures().setHidden(hidden);
      edition(isEnterprise, isCloud);
      const access = checkFeatureAccess("workflows", buildFeatureGateContext());
      expect(access.allowed).toBe(allowed);
      expect(access.visible).toBe(visible);
      expect(access.message).toBe(
        allowed || !visible ? "" : enLocale.enterpriseFeature.pitch.workflows,
      );
    },
  );

  it("keeps an enterprise-only key unlocked on Enterprise with the flag on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    edition(true, false);
    expect(checkFeatureAccess("cipherKeys", buildFeatureGateContext())).toMatchObject({
      allowed: true,
      visible: true,
    });
  });

  it("hides an enterprise-only key on OSS with the flag on, locks it with the flag off", () => {
    expect(checkFeatureAccess("cipherKeys", buildFeatureGateContext())).toMatchObject({
      allowed: false,
      visible: true,
    });
    useHideEnterpriseFeatures().setHidden(true);
    expect(checkFeatureAccess("cipherKeys", buildFeatureGateContext())).toMatchObject({
      allowed: false,
      visible: false,
      message: "",
    });
  });

  it("leaves a pure cloud build as it was, hidden or not", () => {
    edition(false, true);
    const before = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
    useHideEnterpriseFeatures().setHidden(true);
    expect(checkFeatureAccess("cipherKeys", buildFeatureGateContext())).toEqual(before);
    expect(before).toMatchObject({ allowed: false, visible: false });
  });

  it.each([
    ["OSS, flag off", false, false, false, false],
    ["OSS, flag on", true, false, false, true],
    ["Enterprise, flag on", true, true, false, false],
    ["Cloud, flag on", true, false, true, false],
  ])("isHidingEnterpriseFeatures on %s", (_name, hidden, isEnterprise, isCloud, expected) => {
    useHideEnterpriseFeatures().setHidden(hidden);
    edition(isEnterprise, isCloud);
    expect(isHidingEnterpriseFeatures(buildFeatureGateContext())).toBe(expected);
  });

  it.each([
    ["OSS, flag off", false, false, false, false],
    ["OSS, flag on", true, false, false, true],
    ["pure Cloud, flag off", false, false, true, false],
    ["pure Cloud, flag on", true, false, true, false],
  ])("useHidingEnterpriseFeatures on %s", (_name, hidden, isEnterprise, isCloud, expected) => {
    useHideEnterpriseFeatures().setHidden(hidden);
    edition(isEnterprise, isCloud);
    expect(useHidingEnterpriseFeatures().value).toBe(expected);
  });

  it("lockedFeatureKeys lists the locked features until the flag is on, then none", () => {
    expect(lockedFeatureKeys(buildFeatureGateContext())).toContain("workflows");
    useHideEnterpriseFeatures().setHidden(true);
    expect(lockedFeatureKeys(buildFeatureGateContext())).toEqual([]);
  });

  it("featureLockedLocation is unchanged by the flag", () => {
    const off = featureLockedLocation("workflows", { query: { org_identifier: "o" } });
    useHideEnterpriseFeatures().setHidden(true);
    expect(featureLockedLocation("workflows", { query: { org_identifier: "o" } })).toEqual(off);
    expect(off).toMatchObject({ name: "enterpriseFeatureLocked", query: { feature: "workflows" } });
  });
});

describe("withoutLockedFeatures", () => {
  const oss = { isEnterprise: false, isCloud: false, rbac: true };
  const features: FeatureStates = { alerts: "locked", logs: "enabled", rum: "hidden" };

  beforeEach(() => {
    localStorage.clear();
    useHideEnterpriseFeatures().setHidden(false);
  });

  it("returns the map untouched when the switch is off", () => {
    expect(withoutLockedFeatures(features, oss)).toBe(features);
  });

  it("turns locked into hidden on OSS when the switch is on", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(features, oss)).toEqual({
      alerts: "hidden",
      logs: "enabled",
      rum: "hidden",
    });
  });

  it("leaves Enterprise and Cloud untouched", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(features, { ...oss, isEnterprise: true })).toBe(features);
    expect(withoutLockedFeatures(features, { ...oss, isCloud: true })).toBe(features);
  });

  it("passes an absent map through", () => {
    useHideEnterpriseFeatures().setHidden(true);
    expect(withoutLockedFeatures(undefined, oss)).toBeUndefined();
  });
});
