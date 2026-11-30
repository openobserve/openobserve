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
import config from "@/aws-exports";
import store from "@/stores";
import { routeGuard } from "@/utils/zincutils";
import { cipherKeysRouteGuard } from "./cipherKeysRouteGuard";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
vi.mock("@/stores", () => ({ default: { state: { zoConfig: {} as Record<string, unknown> } } }));
vi.mock("@/utils/zincutils", () => ({ routeGuard: vi.fn() }));

const to = { query: { org_identifier: "acme" } } as any;
const toGeneral = { name: "general", query: { org_identifier: "acme" } };

const enter = (zoConfig: Record<string, unknown> | null) => {
  (store.state as any).zoConfig = zoConfig;
  const next = vi.fn();
  cipherKeysRouteGuard(to, {} as any, next);
  return next;
};

beforeEach(() => {
  vi.clearAllMocks();
  config.isEnterprise = "true";
  config.isCloud = "false";
});

describe("cipherKeysRouteGuard", () => {
  it("lets an enterprise build whose /config turns cipher keys on through", () => {
    const next = enter({ cipher_keys_enabled: true });
    expect(next).not.toHaveBeenCalled();
    expect(routeGuard).toHaveBeenLastCalledWith(to, {}, next);
  });

  it("sends an enterprise build whose /config turns cipher keys off to General", () => {
    expect(enter({ cipher_keys_enabled: false })).toHaveBeenCalledWith(toGeneral);
    expect(routeGuard).not.toHaveBeenCalled();
  });

  it("waits for /config on a cold load instead of bouncing a valid deep link", () => {
    for (const zoConfig of [null, {}]) {
      const next = enter(zoConfig);
      expect(next).not.toHaveBeenCalled();
      expect(routeGuard).toHaveBeenLastCalledWith(to, {}, next);
    }
  });

  it("sends OSS to General whatever /config says, never to the locked page", () => {
    config.isEnterprise = "false";
    for (const zoConfig of [
      null,
      {},
      { cipher_keys_enabled: false },
      { cipher_keys_enabled: true },
    ]) {
      const next = enter(zoConfig);
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith(toGeneral);
    }
    expect(routeGuard).not.toHaveBeenCalled();
  });
});
