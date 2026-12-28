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
import { isErrorLog, logMessage } from "./readableLogs";

describe("logMessage", () => {
  it("prefers the plain message field, then the stream's full text fields", () => {
    expect(logMessage({ log: "raw", message: "timeout" })).toBe("timeout");
    expect(logMessage({ message: " ", detail: "disk full" }, ["detail"])).toBe("disk full");
    expect(logMessage({ body: { error: "x" } })).toBe('{"error":"x"}');
  });

  it("shows the whole record when nothing in it is a message", () => {
    expect(logMessage({ a: 1 })).toBe('{"a":1}');
  });
});

describe("isErrorLog", () => {
  it("is true for error levels only", () => {
    expect(isErrorLog({ level: "error" })).toBe(true);
    expect(isErrorLog({ level: "critical" })).toBe(true);
    expect(isErrorLog({ level: "warn" })).toBe(false);
    expect(isErrorLog({ a: 1 })).toBe(false);
  });
});
