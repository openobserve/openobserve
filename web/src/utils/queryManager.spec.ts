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

import { afterEach, describe, expect, it } from "vitest";
import config from "@/aws-exports";
import { hasQueryManager } from "./queryManager";

describe("hasQueryManager", () => {
  const edition = { isEnterprise: config.isEnterprise, isCloud: config.isCloud };

  afterEach(() => {
    Object.assign(config, edition);
  });

  it.each([
    ["true", "false", true],
    ["false", "true", true],
    ["true", "true", true],
    ["false", "false", false],
  ])("isEnterprise=%s isCloud=%s -> %s", (isEnterprise, isCloud, expected) => {
    Object.assign(config, { isEnterprise, isCloud });
    expect(hasQueryManager()).toBe(expected);
  });
});
