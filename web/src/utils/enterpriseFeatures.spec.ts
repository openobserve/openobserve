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
import enLocale from "@/locales/languages/en-US.json";
import {
  lockedMessage,
  checkFeatureAccess,
  buildFeatureGateContext,
  isFeatureKey,
  withFeatureGate,
  featureLockedLocation,
  cipherKeysEnabled,
} from "@/utils/enterpriseFeatures";

describe("enterpriseFeatures", () => {
  beforeEach(() => {
    config.isEnterprise = "false";
    config.isCloud = "false";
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
    it("names the feature and Enterprise in the generic locked message", () => {
      const message = lockedMessage("cipherKeys");
      expect(message).toMatch(/Cipher Keys/);
      expect(message).toMatch(/Enterprise/);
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

    it("hides the feature entirely on OSS", () => {
      const result = checkFeatureAccess("cipherKeys", buildFeatureGateContext());
      expect(result.allowed).toBe(false);
      expect(result.visible).toBe(false);
      expect(result.message).toBe("");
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

    it.each(["incidents", "workflows", "oncall", "rbac"] as const)("hides %s on OSS", (key) => {
      const result = checkFeatureAccess(key, buildFeatureGateContext({ rbac_enabled: true }));
      expect(result.allowed).toBe(false);
      expect(result.visible).toBe(false);
    });

    // The edition offers RBAC, so the admin toggle being off locks it instead of hiding it.
    it("stays visible when RBAC is switched off on Enterprise", () => {
      config.isEnterprise = "true";
      const result = checkFeatureAccess("rbac", buildFeatureGateContext({ rbac_enabled: false }));
      expect(result.allowed).toBe(false);
      expect(result.visible).toBe(true);
    });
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

    it("redirects to the not-found page on OSS, keeping the path, query and hash", () => {
      const guard = vi.fn();
      const next = vi.fn();
      const to = {
        path: "/settings/cipher_keys",
        query: { org_identifier: "o1" },
        hash: "#x",
        fullPath: "/settings/cipher_keys?org_identifier=o1#x",
      };
      withFeatureGate("cipherKeys", guard)(to, {}, next);
      expect(guard).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith({
        name: "notFound",
        params: { catchAll: ["settings", "cipher_keys"] },
        query: { org_identifier: "o1" },
        hash: "#x",
        replace: true,
      });
    });

    it("redirects to the locked page when the feature is visible but locked, preserving org_identifier and the original path", () => {
      config.isCloud = "true";
      const guard = vi.fn();
      const next = vi.fn();
      const to = {
        path: "/dbm/deadlocks",
        query: { org_identifier: "o1" },
        fullPath: "/dbm/deadlocks?org_identifier=o1",
      };
      withFeatureGate("dbmInsights", guard)(to, {}, next);
      expect(guard).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: {
          feature: "dbmInsights",
          org_identifier: "o1",
          redirect: "/dbm/deadlocks?org_identifier=o1",
        },
      });
    });

    it("redirects to the locked page when RBAC is switched off on Enterprise", () => {
      config.isEnterprise = "true";
      const next = vi.fn();
      const to = { path: "/iam", query: {}, fullPath: "/iam" };
      withFeatureGate("rbac", vi.fn(), () => buildFeatureGateContext({ rbac_enabled: false }))(
        to,
        {},
        next,
      );
      expect(next.mock.calls[0][0].name).toBe("enterpriseFeatureLocked");
    });
  });

  describe("featureLockedLocation", () => {
    it("sends a hidden feature to not-found with the path split into catchAll segments", () => {
      const to = { path: "/a/b", query: {}, hash: "", fullPath: "/a/b" };
      expect(featureLockedLocation("passwordPolicy", to)).toEqual({
        name: "notFound",
        params: { catchAll: ["a", "b"] },
        query: {},
        hash: "",
        replace: true,
      });
    });

    it("keeps the locked page on a pure Cloud build even for a feature Cloud does not offer", () => {
      config.isCloud = "true";
      const location = featureLockedLocation("cipherKeys", {
        path: "/x",
        query: {},
        fullPath: "/x",
      });
      expect(location.name).toBe("enterpriseFeatureLocked");
    });

    it("keeps the locked page for a visible feature on a pure Cloud build", () => {
      config.isCloud = "true";
      const location = featureLockedLocation("dbmInsights", {
        path: "/x",
        query: {},
        fullPath: "/x",
      });
      expect(location.name).toBe("enterpriseFeatureLocked");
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

    it.each(KEYS)("hides %s on OSS", (key) => {
      const access = checkFeatureAccess(key, buildFeatureGateContext());
      expect(access.allowed).toBe(false);
      expect(access.visible).toBe(false);
      expect(access.message).toBe("");
    });

    it("locks dbmInsights on a pure Cloud build with a feature-specific pitch", () => {
      config.isCloud = "true";
      const access = checkFeatureAccess("dbmInsights", buildFeatureGateContext());
      expect(access.allowed).toBe(false);
      expect(access.visible).toBe(true);
      expect(access.message).toBe(enLocale.enterpriseFeature.pitch.dbmInsights);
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
