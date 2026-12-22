// Copyright 2026 OpenObserve Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { describe, expect, it } from "vitest";
import {
  CUSTOM_WEBHOOK_FORM_METADATA,
  keptMetadata,
  mergeDestinationMetadata,
  pickOwnedMetadata,
  pipelineFormMetadata,
} from "@/utils/destinationMetadata";

describe("destinationMetadata", () => {
  it("keeps unowned saved keys and drops owned, blank and non-string values", () => {
    expect(
      keptMetadata(
        {
          prebuilt_type: "msteams",
          credential_webhookUrl: "https://redacted.example.com",
          render_format: "teams_adaptivecard",
          payload_format: "rendered",
          blank: "  ",
          number: 42,
        },
        CUSTOM_WEBHOOK_FORM_METADATA,
      ),
    ).toEqual({
      prebuilt_type: "msteams",
      credential_webhookUrl: "https://redacted.example.com",
      render_format: "teams_adaptivecard",
    });
  });

  it("parses JSON strings and ignores invalid or non-object input", () => {
    expect(
      keptMetadata(JSON.stringify({ render_format: "teams_adaptivecard", blank: "" })),
    ).toEqual({ render_format: "teams_adaptivecard" });
    expect(keptMetadata("not json")).toEqual({});
    expect(keptMetadata(null)).toEqual({});
    expect(keptMetadata(["x"])).toEqual({});
  });

  it("is deterministic with stateful regexes", () => {
    const owned = /^payload_format$/g;
    const saved = { payload_format: "legacy", render_format: "rendered" };
    expect(keptMetadata(saved, owned)).toEqual({ render_format: "rendered" });
    expect(keptMetadata(saved, owned)).toEqual({ render_format: "rendered" });
  });

  it("lets form metadata win over saved metadata", () => {
    expect(
      mergeDestinationMetadata(
        {
          render_format: "teams_adaptivecard",
          payload_format: "rendered",
          blank: "",
        },
        CUSTOM_WEBHOOK_FORM_METADATA,
        { payload_format: "legacy" },
      ),
    ).toEqual({
      render_format: "teams_adaptivecard",
      payload_format: "legacy",
    });
  });

  it("scopes pipeline-owned keys to their destination type", () => {
    expect(pipelineFormMetadata("splunk")?.test("source")).toBe(true);
    expect(pipelineFormMetadata("splunk")?.test("ddsource")).toBe(false);
    expect(pipelineFormMetadata("datadog")?.test("service")).toBe(true);
    expect(pipelineFormMetadata("custom")).toBeUndefined();
    expect(pipelineFormMetadata("constructor")).toBeUndefined();
  });

  it("picks only form-owned string keys from saved metadata", () => {
    expect(
      pickOwnedMetadata(
        JSON.stringify({ source: "my_source", render_format: "x", hostname: 3 }),
        pipelineFormMetadata("splunk"),
      ),
    ).toEqual({ source: "my_source" });
  });
});
