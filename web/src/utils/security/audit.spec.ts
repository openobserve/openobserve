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
import { auditAction } from "./audit";

const row = (method: string, path: string, query = "", status_code = 200, verb?: string) => ({
  method,
  path,
  query,
  status_code,
  verb,
});

describe("auditAction", () => {
  it("takes the server's verb, which it reads from the row's action", () => {
    expect(auditAction(row("POST", "o/security/sources/s/include", "", 200, "changed"))).toBe(
      "changed",
    );
    expect(auditAction(row("POST", "o/security/sources/classify", "", 200, "unchanged"))).toBe(
      "unchanged",
    );
    expect(auditAction(row("POST", "o/security/sources/s/include", "", 403, "refused"))).toBe(
      "refused",
    );
  });

  it("never shows a refused write as a change", () => {
    expect(auditAction(row("POST", "o/security/sources/s/include", "", 403))).toBe("refused");
    expect(auditAction(row("DELETE", "v2/o/alerts/2abc", "", 500))).toBe("refused");
    expect(auditAction(row("POST", "o/security/cases", "", 403, "someday"))).toBe("refused");
  });

  it("reads rows without a verb from their method and route", () => {
    expect(auditAction(row("DELETE", "o/streams/s"))).toBe("deleted");
    expect(auditAction(row("POST", "v2/o/alerts"))).toBe("created");
    expect(auditAction(row("PUT", "v2/o/alerts/2abc"))).toBe("changed");
    expect(auditAction(row("PATCH", "v2/o/alerts/incidents/1/update"))).toBe("changed");
  });

  it("tells turning a detection off from turning it on", () => {
    expect(auditAction(row("PATCH", "v2/o/alerts/2abc/enable", "value=false"))).toBe("disabled");
    expect(auditAction(row("PATCH", "v2/o/alerts/2abc/enable", "folder=f&value=false"))).toBe(
      "disabled",
    );
    expect(auditAction(row("PATCH", "v2/o/alerts/2abc/enable", "value=true"))).toBe("enabled");
  });
});
