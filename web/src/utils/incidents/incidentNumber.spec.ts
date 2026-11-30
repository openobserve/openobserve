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

import { expect, it } from "vitest";
import { incidentDisplayId } from "./incidentNumber";

it("shows the raw incident ID until the human number is available", () => {
  expect(incidentDisplayId({ id: "35ma5a8XbS9GKAiP6Cur0DIlJ2T" })).toBe(
    "35ma5a8XbS9GKAiP6Cur0DIlJ2T",
  );
});

it("shows the assigned incident number", () => {
  expect(incidentDisplayId({ id: "internal", number: 2490 })).toBe("INC-2490");
});
