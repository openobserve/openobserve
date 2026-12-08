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
import { approvalResumeOf, isApprovalResumePrompt, isApprovalResumeText } from "./approvalResume";

const ID = "apr_8322fe27c073007f4499";

describe("isApprovalResumeText", () => {
  it("hides the real marker", () => {
    expect(isApprovalResumeText(`[o2-approval-result ${ID}]`)).toBe(true);
    expect(isApprovalResumeText(`  [o2-approval-result ${ID}] \nrest`)).toBe(true);
  });

  it.each([
    ["a free-form id", "[o2-approval-result example]"],
    ["a short id", "[o2-approval-result apr_8322fe27c073007f449]"],
    ["a long id", "[o2-approval-result apr_8322fe27c073007f44990]"],
    ["an uppercase id", "[o2-approval-result apr_8322FE27C073007F4499]"],
    ["a missing prefix", "[o2-approval-result 8322fe27c073007f4499]"],
    ["trailing text on the line", `[o2-approval-result ${ID}] more`],
  ])("shows %s", (_name, text) => {
    expect(isApprovalResumeText(text)).toBe(false);
  });
});

describe("isApprovalResumePrompt", () => {
  it("hides only user messages carrying the real marker", () => {
    const content = `[o2-approval-result ${ID}]`;
    expect(isApprovalResumePrompt({ role: "user", content })).toBe(true);
    expect(isApprovalResumePrompt({ role: "assistant", content })).toBe(false);
    expect(isApprovalResumePrompt({ role: "user", content: "[o2-approval-result example]" })).toBe(
      false,
    );
  });
});

describe("approvalResumeOf", () => {
  const query = `[o2-approval-result ${ID}]\nContinue`;

  it("accepts a resume whose id matches its query", () => {
    expect(approvalResumeOf({ resume: { approval_id: ID, query } } as never)).toEqual({
      approvalId: ID,
      query,
    });
  });

  it("rejects a loose id", () => {
    const loose = { approval_id: "example", query: "[o2-approval-result example]" };
    expect(approvalResumeOf({ resume: loose } as never)).toBeNull();
  });
});
