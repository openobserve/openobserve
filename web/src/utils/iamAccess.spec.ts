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
import { iamSectionAccess, type IamAccessInput } from "@/utils/iamAccess";

type Edition = "oss" | "enterprise" | "cloud";

const access = (edition: Edition, input: Partial<IamAccessInput> = {}) => {
  config.isEnterprise = edition === "enterprise" ? "true" : "false";
  config.isCloud = edition === "cloud" ? "true" : "false";
  return iamSectionAccess({ zoConfig: {}, isCloud: false, isMeta: false, ...input });
};

describe("iamSectionAccess", () => {
  beforeEach(() => {
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  it("keeps users, ingestion tokens and organizations open in every edition", () => {
    for (const edition of ["oss", "enterprise", "cloud"] as Edition[]) {
      const sections = access(edition);
      expect(sections.users).toEqual({ visible: true });
      expect(sections.ingestionTokens).toEqual({ visible: true });
      expect(sections.organizations).toEqual({ visible: true });
    }
  });

  describe("serviceAccounts", () => {
    it("is visible unless the server turns service accounts off", () => {
      expect(access("oss", { zoConfig: {} }).serviceAccounts.visible).toBe(true);
      expect(
        access("oss", { zoConfig: { service_account_enabled: true } }).serviceAccounts.visible,
      ).toBe(true);
      expect(
        access("oss", { zoConfig: { service_account_enabled: false } }).serviceAccounts.visible,
      ).toBe(false);
    });
  });

  describe("syntheticsTokens", () => {
    it("is visible and unlocked by default", () => {
      expect(access("oss").syntheticsTokens).toEqual({ visible: true, licenseLocked: false });
    });

    it("hides on synthetics_enabled false", () => {
      expect(access("oss", { zoConfig: { synthetics_enabled: false } }).syntheticsTokens).toEqual({
        visible: false,
        licenseLocked: false,
      });
    });

    it("hides on a hidden license and locks on a locked one", () => {
      expect(
        access("oss", { zoConfig: { features: { synthetics: "hidden" } } }).syntheticsTokens
          .visible,
      ).toBe(false);
      expect(
        access("oss", { zoConfig: { features: { synthetics: "locked" } } }).syntheticsTokens,
      ).toEqual({ visible: true, licenseLocked: true });
    });

    it("keeps a locked license listed even where the runtime flag is off", () => {
      const zoConfig = { synthetics_enabled: false, features: { synthetics: "locked" } };
      expect(access("oss", { zoConfig }).syntheticsTokens).toEqual({
        visible: true,
        licenseLocked: true,
      });
    });
  });

  describe("mcpServer", () => {
    it("has no edition gate", () => {
      for (const edition of ["oss", "enterprise", "cloud"] as Edition[]) {
        expect(access(edition).mcpServer).toEqual({ visible: true, licenseLocked: false });
      }
    });

    it("follows only the mcp license", () => {
      expect(access("oss", { zoConfig: { features: { mcp: "hidden" } } }).mcpServer.visible).toBe(
        false,
      );
      expect(access("oss", { zoConfig: { features: { mcp: "locked" } } }).mcpServer).toEqual({
        visible: true,
        licenseLocked: true,
      });
    });
  });

  describe("invitations", () => {
    it("follows the isCloud input, not the build flag", () => {
      expect(access("oss", { isCloud: true }).invitations.visible).toBe(true);
      expect(access("oss", { isCloud: false }).invitations.visible).toBe(false);
      expect(access("cloud", { isCloud: false }).invitations.visible).toBe(false);
    });
  });

  describe.each(["groups", "roles"] as const)("%s", (key) => {
    it("is hidden on an OSS build", () => {
      expect(access("oss")[key].visible).toBe(false);
    });

    it("is visible and unlocked on enterprise and cloud with RBAC on", () => {
      for (const edition of ["enterprise", "cloud"] as Edition[]) {
        expect(access(edition)[key]).toMatchObject({
          visible: true,
          locked: false,
          licenseLocked: false,
          lockedShowUpgradeCta: true,
        });
      }
    });

    it("stays listed but locked, with no upgrade CTA, when RBAC is switched off", () => {
      const section = access("enterprise", { zoConfig: { rbac_enabled: false } })[key];
      expect(section.visible).toBe(true);
      expect(section.locked).toBe(true);
      expect(section.lockedShowUpgradeCta).toBe(false);
      expect(section.lockedMessage).toBeTruthy();
    });

    it("hides on a hidden rbac license and flags a locked one", () => {
      expect(
        access("enterprise", { zoConfig: { features: { rbac: "hidden" } } })[key].visible,
      ).toBe(false);
      expect(
        access("enterprise", { zoConfig: { features: { rbac: "locked" } } })[key],
      ).toMatchObject({ visible: true, licenseLocked: true });
    });
  });

  describe("quota", () => {
    it("is meta-org only: a hide, not a lock", () => {
      expect(access("enterprise", { isMeta: false }).quota.visible).toBe(false);
      expect(access("enterprise", { isMeta: true }).quota.visible).toBe(true);
    });

    it("is hidden on an OSS build even for the meta org", () => {
      expect(access("oss", { isMeta: true }).quota.visible).toBe(false);
    });

    it("follows the ratelimit license, not the rbac one", () => {
      const meta = { isMeta: true };
      expect(
        access("enterprise", { ...meta, zoConfig: { features: { ratelimit: "hidden" } } }).quota
          .visible,
      ).toBe(false);
      expect(
        access("enterprise", { ...meta, zoConfig: { features: { ratelimit: "locked" } } }).quota,
      ).toMatchObject({ visible: true, licenseLocked: true });
      expect(
        access("enterprise", { ...meta, zoConfig: { features: { rbac: "locked" } } }).quota
          .licenseLocked,
      ).toBe(false);
    });
  });
});
