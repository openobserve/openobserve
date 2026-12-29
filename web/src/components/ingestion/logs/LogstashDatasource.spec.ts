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

import { describe, it, expect, vi } from "vitest";
import LogstashDatasource from "./LogstashDatasource.vue";
import store from "../../../test/unit/helpers/store";

// Mock dependencies
vi.mock("../../../aws-exports", () => ({
  default: {
    aws_project_region: "us-east-1",
    aws_cognito_region: "us-east-1",
    isCloud: "false",
    isEnterprise: "false",
  },
}));

vi.mock("../../../utils/zincutils", () => ({
  getEndPoint: vi.fn(),
  getImageURL: vi.fn(),
  getIngestionURL: vi.fn(),
}));

vi.mock("vuex", () => ({
  useStore: () => store,
}));

describe("LogstashDatasource.vue Component Logic", () => {
  // Test 44: Component name is correctly defined
  it("should have correct component name", () => {
    expect(LogstashDatasource.name).toBe("logstash-datasource");
  });

  // Test 45: Component has correct props definition
  it("should define currOrgIdentifier prop correctly", () => {
    expect(LogstashDatasource.props).toHaveProperty("currOrgIdentifier");
    expect(LogstashDatasource.props.currOrgIdentifier.type).toBe(String);
  });

  // Test 46: Component has correct props definition for currUserEmail
  it("should define currUserEmail prop correctly", () => {
    expect(LogstashDatasource.props).toHaveProperty("currUserEmail");
    expect(LogstashDatasource.props.currUserEmail.type).toBe(String);
  });

  // Test 47: Component has CredentialCodeBlock in components
  it("should have CredentialCodeBlock component registered", () => {
    expect(LogstashDatasource.components).toHaveProperty("CredentialCodeBlock");
  });

  // Test 69: Component properties are properly typed
  it("should have properly typed component properties", () => {
    expect(LogstashDatasource.name).toBeDefined();
    expect(LogstashDatasource.props).toBeDefined();
    expect(LogstashDatasource.components).toBeDefined();
    expect(LogstashDatasource.setup).toBeDefined();
    expect(typeof LogstashDatasource.setup).toBe("function");
  });
});
