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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clampRelativePeriod,
  clampToMaxRange,
  collectRunMessages,
  emptyRunMessages,
  settleRunNotice,
  type TracesAnswer,
} from "./tracesRunNotice";

const NOTICE = "Please be aware that the response is based on partial data";
const DIVIDE = `code: 'Internal error', message: "External error: Arrow error: Divide by zero error"`;
const CAST = `code: 'Internal error', message: "Cast error: Cannot cast string 'POST /reserve' to value of Int64 type"`;
const CAP = "Warn: results are capped to meet default limit";
const STREAM_CLAMP = `${NOTICE} \n reached max query range limit`;
const HOUR_US = 3_600_000_000;

const settle = (...answers: TracesAnswer[]) => {
  const messages = emptyRunMessages();
  for (const answer of answers) collectRunMessages(messages, answer);
  return settleRunNotice(messages, { timezone: "UTC" });
};

describe("settleRunNotice", () => {
  it("gives no text and no icon for a good run", () => {
    expect(settle({ function_error: [] }, {})).toEqual({
      functionError: "",
      rowLimitCut: false,
      outOfMemory: false,
    });
  });

  it("shows a divide by zero failure with the partial notice and no row-limit icon", () => {
    expect(settle({ is_partial: true, function_error: [DIVIDE, NOTICE] })).toEqual({
      functionError: `${DIVIDE}\n${NOTICE}`,
      rowLimitCut: false,
      outOfMemory: false,
    });
  });

  it("shows a cast failure", () => {
    const notice = settle({ is_partial: true, function_error: [CAST, NOTICE] });
    expect(notice.functionError).toContain("Cannot cast string 'POST /reserve'");
    expect(notice.rowLimitCut).toBe(false);
  });

  it("accepts function_error as one string", () => {
    expect(settle({ function_error: "Divide by zero" }).functionError).toBe("Divide by zero");
  });

  it("keeps a failure once when several answers repeat it", () => {
    const answer = { is_partial: true, function_error: [DIVIDE, NOTICE] };
    expect(settle(answer, answer).functionError).toBe(`${DIVIDE}\n${NOTICE}`);
  });

  it("reads the cap note alone as a row-limit cut and leaves it out of the text", () => {
    expect(settle({ is_partial: true, function_error: [CAP, NOTICE] })).toEqual({
      functionError: "",
      rowLimitCut: true,
      outOfMemory: false,
    });
  });

  it("reads a cap note appended after a failure on its own line as the failure only", () => {
    const notice = settle({ is_partial: true, function_error: [`${DIVIDE}\n${CAP}`] });
    expect(notice.functionError).toBe(DIVIDE);
    expect(notice.rowLimitCut).toBe(false);
  });

  it("reads is_partial with no message, or the bare notice, as a row-limit cut", () => {
    expect(settle({ is_partial: true }).rowLimitCut).toBe(true);
    expect(settle({ is_partial: true, function_error: [NOTICE] })).toEqual({
      functionError: "",
      rowLimitCut: true,
      outOfMemory: false,
    });
  });

  it("never shows the icon with a range clamp", () => {
    const notice = settle({ is_partial: true, function_error: [STREAM_CLAMP, CAP] });
    expect(notice.rowLimitCut).toBe(false);
    expect(notice.functionError).toBe(`${NOTICE}\nreached max query range limit`);
  });

  it("never shows the icon when the answer carries a new range", () => {
    const notice = settle({ is_partial: true, new_start_time: 1, new_end_time: 2 });
    expect(notice.rowLimitCut).toBe(false);
  });

  it("adds the returned range to the clamp text", () => {
    const notice = settle({
      is_partial: true,
      function_error: ["Query duration is modified due to query range restriction of 1 hours"],
      new_start_time: Date.UTC(2026, 10, 25, 1, 0, 0) * 1000,
      new_end_time: Date.UTC(2026, 10, 25, 2, 0, 0) * 1000,
    });
    expect(notice.functionError).toContain("due to query range restriction");
    expect(notice.functionError).toContain("2026-11-25 01:00:00");
    expect(notice.functionError).toContain("2026-11-25 02:00:00");
  });

  it("puts the clamp text after the failure", () => {
    const notice = settle({ is_partial: true, function_error: [DIVIDE, STREAM_CLAMP] });
    expect(notice.functionError).toBe(`${DIVIDE}\n${NOTICE}\nreached max query range limit`);
    expect(notice.rowLimitCut).toBe(false);
  });

  it("flags an out of memory failure", () => {
    const notice = settle({ function_error: ["Resources exhausted: Failed to allocate 1 MB"] });
    expect(notice.outOfMemory).toBe(true);
    expect(settle({ function_error: [DIVIDE] }).outOfMemory).toBe(false);
  });

  it("drops blank and non-text entries", () => {
    expect(settle({ function_error: ["", "  ", 3, null] }).functionError).toBe("");
  });
});

describe("clampRelativePeriod", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("gives the largest relative period that fits the limit", () => {
    expect(clampRelativePeriod("6h", 1)).toBe("1h");
    expect(clampRelativePeriod("6d", 24)).toBe("24h");
  });

  it("leaves a pick that fits, or no limit", () => {
    expect(clampRelativePeriod("15m", 1)).toBeNull();
    expect(clampRelativePeriod("1h", 1)).toBeNull();
    expect(clampRelativePeriod("6h", 0)).toBeNull();
    expect(clampRelativePeriod("6h", -1)).toBeNull();
  });
});

describe("clampToMaxRange", () => {
  it("keeps the end and moves the start", () => {
    expect(clampToMaxRange({ startTime: 0, endTime: 6 * HOUR_US }, 1)).toEqual({
      startTime: 5 * HOUR_US,
      endTime: 6 * HOUR_US,
      clamped: true,
    });
  });

  it("leaves a window that fits, or no limit", () => {
    const window = { startTime: 0, endTime: HOUR_US };
    expect(clampToMaxRange(window, 1)).toEqual({ ...window, clamped: false });
    expect(clampToMaxRange({ startTime: 0, endTime: 6 * HOUR_US }, -1).clamped).toBe(false);
  });
});
