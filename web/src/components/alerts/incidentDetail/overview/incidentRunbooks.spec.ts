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
import { incidentRunbooks } from "./incidentRunbooks";

describe("incidentRunbooks", () => {
  it("lists each linked runbook once, with its address without scheme, credentials or query", () => {
    expect(
      incidentRunbooks([
        { name: "a", runbook_url: " https://user:pw@wiki.example.com/runbooks/oom/?v=2#top " },
        { name: "b", runbook_url: "https://wiki.example.com/" },
        { name: "c", runbook_url: "https://wiki.example.com/" },
      ]),
    ).toEqual([
      {
        alertName: "a",
        url: "https://user:pw@wiki.example.com/runbooks/oom/?v=2#top",
        address: "wiki.example.com/runbooks/oom",
      },
      { alertName: "b", url: "https://wiki.example.com/", address: "wiki.example.com" },
    ]);
  });

  it("skips alerts with no runbook, and links that are not http", () => {
    expect(
      incidentRunbooks([
        { name: "none" },
        { name: "empty", runbook_url: "" },
        { name: "script", runbook_url: "javascript:alert(1)" },
        { name: "number", runbook_url: 4 as never },
      ]),
    ).toEqual([]);
  });
});
