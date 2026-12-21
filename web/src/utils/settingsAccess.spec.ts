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

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "false", isCloud: "false" } }));

import config from "@/aws-exports";
import {
  settingsSectionAccess,
  slackSettingsVisible,
  type SettingsAccessInput,
  type SettingsSectionKey,
} from "@/utils/settingsAccess";

type Edition = "oss" | "enterprise" | "cloud" | "hybrid";

const setEdition = (edition: Edition) => {
  config.isEnterprise = edition === "enterprise" || edition === "hybrid" ? "true" : "false";
  config.isCloud = edition === "cloud" || edition === "hybrid" ? "true" : "false";
};

// isEnterprise/isCloud inputs mirror the build flags, as the Settings hub passes them.
const access = (
  edition: Edition,
  input: Partial<SettingsAccessInput> = {},
): ReturnType<typeof settingsSectionAccess> => {
  setEdition(edition);
  return settingsSectionAccess({
    zoConfig: {},
    isEnterprise: config.isEnterprise === "true",
    isCloud: config.isCloud === "true",
    isMeta: false,
    isOrgAdmin: false,
    orgStorageEnabled: false,
    ...input,
  });
};

const visibleIn = (
  key: SettingsSectionKey,
  edition: Edition,
  input?: Partial<SettingsAccessInput>,
) => access(edition, input)[key].visible;

describe("settingsSectionAccess", () => {
  beforeEach(() => setEdition("oss"));

  it("keeps general and organization open in every edition", () => {
    for (const edition of ["oss", "enterprise", "cloud", "hybrid"] as Edition[]) {
      expect(access(edition).general).toEqual({ visible: true });
      expect(access(edition).organization).toEqual({ visible: true });
    }
  });

  describe("cipher-keys", () => {
    it("needs enterprise and the cipher_keys_enabled flag", () => {
      expect(
        visibleIn("cipher-keys", "enterprise", { zoConfig: { cipher_keys_enabled: true } }),
      ).toBe(true);
      expect(visibleIn("cipher-keys", "enterprise", { zoConfig: {} })).toBe(false);
      expect(
        visibleIn("cipher-keys", "enterprise", { zoConfig: { cipher_keys_enabled: false } }),
      ).toBe(false);
      expect(visibleIn("cipher-keys", "oss", { zoConfig: { cipher_keys_enabled: true } })).toBe(
        false,
      );
      expect(visibleIn("cipher-keys", "cloud", { zoConfig: { cipher_keys_enabled: true } })).toBe(
        false,
      );
    });
  });

  describe("secrets", () => {
    it("follows the isEnterprise input outside the meta org", () => {
      expect(visibleIn("secrets", "oss", { isEnterprise: true })).toBe(true);
      expect(visibleIn("secrets", "enterprise", { isEnterprise: false })).toBe(false);
    });

    it("lists in the meta org only for a known org admin", () => {
      expect(visibleIn("secrets", "enterprise", { isMeta: true, isOrgAdmin: true })).toBe(true);
      expect(visibleIn("secrets", "enterprise", { isMeta: true, isOrgAdmin: false })).toBe(false);
      expect(
        visibleIn("secrets", "oss", { isEnterprise: false, isMeta: true, isOrgAdmin: true }),
      ).toBe(false);
    });
  });

  describe("support_sessions", () => {
    const on = { zoConfig: { support_sessions_enabled: true }, isMeta: true };

    it("needs enterprise, the meta org and the support_sessions_enabled flag", () => {
      expect(visibleIn("support_sessions", "enterprise", on)).toBe(true);
      expect(visibleIn("support_sessions", "enterprise", { ...on, isMeta: false })).toBe(false);
      expect(visibleIn("support_sessions", "enterprise", { ...on, zoConfig: {} })).toBe(false);
      expect(
        visibleIn("support_sessions", "enterprise", {
          ...on,
          zoConfig: { support_sessions_enabled: false },
        }),
      ).toBe(false);
      expect(visibleIn("support_sessions", "oss", on)).toBe(false);
      expect(visibleIn("support_sessions", "cloud", on)).toBe(false);
    });

    it("is unlocked wherever the edition offers it", () => {
      expect(access("enterprise", on).support_sessions.locked).toBe(false);
    });
  });

  describe("org_domain_mapping and user_management and organization_management", () => {
    it("follow the isCloud input; the last two also need the meta org", () => {
      expect(visibleIn("org_domain_mapping", "oss", { isCloud: true })).toBe(true);
      expect(visibleIn("org_domain_mapping", "cloud", { isCloud: false })).toBe(false);
      for (const key of ["user_management", "organization_management"] as const) {
        expect(visibleIn(key, "oss", { isCloud: true, isMeta: true })).toBe(true);
        expect(visibleIn(key, "oss", { isCloud: true, isMeta: false })).toBe(false);
        expect(visibleIn(key, "oss", { isCloud: false, isMeta: true })).toBe(false);
      }
    });
  });

  describe("announcements", () => {
    it("needs the isEnterprise input and the meta org", () => {
      expect(visibleIn("announcements", "oss", { isEnterprise: true, isMeta: true })).toBe(true);
      expect(visibleIn("announcements", "oss", { isEnterprise: true, isMeta: false })).toBe(false);
      expect(visibleIn("announcements", "oss", { isEnterprise: false, isMeta: true })).toBe(false);
    });
  });

  describe("enterprise-only sections", () => {
    const enterpriseOnly = ["regex_patterns", "pipeline_destinations"] as const;

    it.each(enterpriseOnly)("%s is visible and unlocked on enterprise only", (key) => {
      expect(access("enterprise")[key]).toMatchObject({ visible: true, locked: false });
      expect(access("hybrid")[key]).toMatchObject({ visible: true, locked: false });
      expect(access("oss")[key].visible).toBe(false);
      expect(access("cloud")[key].visible).toBe(false);
    });

    it.each(["domain_management", "password_policy", "license"] as const)(
      "%s additionally needs the meta org",
      (key) => {
        expect(visibleIn(key, "enterprise", { isMeta: true })).toBe(true);
        expect(visibleIn(key, "enterprise", { isMeta: false })).toBe(false);
        expect(visibleIn(key, "oss", { isMeta: true })).toBe(false);
        expect(visibleIn(key, "cloud", { isMeta: true })).toBe(false);
        expect(access("enterprise", { isMeta: true })[key].licenseLocked).toBeUndefined();
      },
    );
  });

  describe("nodes", () => {
    it("is shown on OSS and enterprise to the meta org, never on pure cloud", () => {
      expect(visibleIn("nodes", "oss", { isMeta: true })).toBe(true);
      expect(visibleIn("nodes", "enterprise", { isMeta: true })).toBe(true);
      expect(visibleIn("nodes", "hybrid", { isMeta: true })).toBe(true);
      expect(visibleIn("nodes", "cloud", { isMeta: true })).toBe(false);
      expect(visibleIn("nodes", "oss", { isMeta: false })).toBe(false);
    });
  });

  describe("telephony", () => {
    it("needs an edition that offers on-call", () => {
      expect(visibleIn("telephony", "enterprise")).toBe(true);
      expect(visibleIn("telephony", "cloud")).toBe(true);
      expect(visibleIn("telephony", "oss")).toBe(false);
    });

    it("hides only on an explicit oncall_enabled false", () => {
      expect(visibleIn("telephony", "enterprise", { zoConfig: { oncall_enabled: false } })).toBe(
        false,
      );
      expect(visibleIn("telephony", "enterprise", { zoConfig: { oncall_enabled: true } })).toBe(
        true,
      );
    });

    it("hides on a hidden license and locks on a locked one, even with the runtime flag off", () => {
      const hidden = { features: { oncall: "hidden" } };
      const locked = { features: { oncall: "locked" }, oncall_enabled: false };
      expect(visibleIn("telephony", "enterprise", { zoConfig: hidden })).toBe(false);
      expect(access("enterprise", { zoConfig: locked }).telephony).toMatchObject({
        visible: true,
        licenseLocked: true,
      });
      expect(access("enterprise").telephony.licenseLocked).toBe(false);
    });
  });

  describe("slack", () => {
    it("needs an edition that offers Slack and the org's slack_enabled", () => {
      const on = { slack_enabled: true };
      expect(visibleIn("slack", "enterprise", { zoConfig: on })).toBe(true);
      expect(visibleIn("slack", "cloud", { zoConfig: on })).toBe(true);
      expect(visibleIn("slack", "oss", { zoConfig: on })).toBe(false);
      expect(visibleIn("slack", "enterprise", { zoConfig: {} })).toBe(false);
      expect(visibleIn("slack", "enterprise", { zoConfig: { slack_enabled: false } })).toBe(false);
    });

    it("slackSettingsVisible tolerates a config that has not loaded", () => {
      setEdition("enterprise");
      expect(slackSettingsVisible(undefined)).toBe(false);
      expect(slackSettingsVisible({ slack_enabled: true })).toBe(true);
    });
  });

  describe("storageSettings", () => {
    it("is enterprise only", () => {
      expect(visibleIn("storageSettings", "enterprise")).toBe(true);
      expect(visibleIn("storageSettings", "oss")).toBe(false);
      expect(
        visibleIn("storageSettings", "cloud", { isCloud: true, orgStorageEnabled: true }),
      ).toBe(false);
    });

    it("on cloud also needs the org storage toggle", () => {
      expect(visibleIn("storageSettings", "hybrid", { orgStorageEnabled: false })).toBe(false);
      expect(visibleIn("storageSettings", "hybrid", { orgStorageEnabled: true })).toBe(true);
    });

    it("ignores the org storage toggle off cloud", () => {
      expect(visibleIn("storageSettings", "enterprise", { orgStorageEnabled: false })).toBe(true);
    });

    it("follows the byob license", () => {
      expect(
        visibleIn("storageSettings", "enterprise", { zoConfig: { features: { byob: "hidden" } } }),
      ).toBe(false);
      expect(
        access("enterprise", { zoConfig: { features: { byob: "locked" } } }).storageSettings,
      ).toMatchObject({ visible: true, licenseLocked: true });
      expect(access("enterprise").storageSettings.licenseLocked).toBe(false);
    });
  });

  describe("correlation_settings", () => {
    it("is enterprise only", () => {
      expect(visibleIn("correlation_settings", "enterprise")).toBe(true);
      expect(visibleIn("correlation_settings", "oss")).toBe(false);
      expect(visibleIn("correlation_settings", "cloud")).toBe(false);
    });

    it("hides on service_streams_enabled false or a hidden correlation license", () => {
      expect(
        visibleIn("correlation_settings", "enterprise", {
          zoConfig: { service_streams_enabled: false },
        }),
      ).toBe(false);
      expect(
        visibleIn("correlation_settings", "enterprise", {
          zoConfig: { features: { correlation: "hidden" } },
        }),
      ).toBe(false);
    });

    it("shows the lock only when both correlation and alerts are locked", () => {
      const lock = (features: Record<string, string>) =>
        access("enterprise", { zoConfig: { features } }).correlation_settings;
      expect(lock({ correlation: "locked", alerts: "locked" })).toMatchObject({
        visible: true,
        licenseLocked: true,
      });
      expect(lock({ correlation: "locked" }).licenseLocked).toBe(false);
      expect(lock({ alerts: "locked" }).licenseLocked).toBe(false);
    });
  });

  describe("queryManagement", () => {
    it("is enterprise and meta-org only", () => {
      expect(visibleIn("queryManagement", "enterprise", { isMeta: true })).toBe(true);
      expect(visibleIn("queryManagement", "enterprise", { isMeta: false })).toBe(false);
      expect(visibleIn("queryManagement", "oss", { isMeta: true })).toBe(false);
    });

    it("follows the query_management license", () => {
      const meta = { isMeta: true };
      expect(
        visibleIn("queryManagement", "enterprise", {
          ...meta,
          zoConfig: { features: { query_management: "hidden" } },
        }),
      ).toBe(false);
      expect(
        access("enterprise", { ...meta, zoConfig: { features: { query_management: "locked" } } })
          .queryManagement,
      ).toMatchObject({ visible: true, licenseLocked: true });
    });
  });

  describe("synthetics_locations", () => {
    it("ships in OSS but only for the meta org", () => {
      expect(visibleIn("synthetics_locations", "oss", { isMeta: true })).toBe(true);
      expect(visibleIn("synthetics_locations", "oss", { isMeta: false })).toBe(false);
    });

    it("follows the synthetics license and runtime flag", () => {
      const meta = { isMeta: true };
      expect(
        visibleIn("synthetics_locations", "oss", {
          ...meta,
          zoConfig: { synthetics_enabled: false },
        }),
      ).toBe(false);
      expect(
        visibleIn("synthetics_locations", "oss", {
          ...meta,
          zoConfig: { features: { synthetics: "hidden" } },
        }),
      ).toBe(false);
      expect(
        access("oss", {
          ...meta,
          zoConfig: { synthetics_enabled: false, features: { synthetics: "locked" } },
        }).synthetics_locations,
      ).toEqual({ visible: true, licenseLocked: true });
    });
  });

  describe.each(["ai_toolsets", "ai_memory"] as const)("%s", (key) => {
    it("is enterprise only", () => {
      expect(visibleIn(key, "enterprise")).toBe(true);
      expect(visibleIn(key, "oss")).toBe(false);
      expect(visibleIn(key, "cloud")).toBe(false);
    });

    it("is closed by either the ai_toolsets or the ai_assistant license", () => {
      for (const feature of ["ai_toolsets", "ai_assistant"]) {
        expect(
          visibleIn(key, "enterprise", { zoConfig: { features: { [feature]: "hidden" } } }),
        ).toBe(false);
        expect(
          access("enterprise", { zoConfig: { features: { [feature]: "locked" } } })[key],
        ).toMatchObject({ visible: true, licenseLocked: true });
      }
      expect(access("enterprise")[key].licenseLocked).toBe(false);
    });
  });

  it("gives toolsets and memory the same access", () => {
    const zoConfig = { features: { ai_assistant: "locked" } };
    const sections = access("enterprise", { zoConfig });
    expect(sections.ai_memory).toEqual(sections.ai_toolsets);
  });
});
