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
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { experimentStatusLabel } from "./experimentStatus";

const t = i18n.global.t as unknown as TranslateFn;

describe("experimentStatusLabel", () => {
  it("names a two-word status in sentence case, like the one-word ones", () => {
    expect(experimentStatusLabel("execution_failed", t)).toBe("Execution failed");
    expect(experimentStatusLabel("in_progress", t)).toBe("In progress");
    expect(experimentStatusLabel("completed", t)).toBe("Completed");
  });

  it("keeps the server's word for a status the app does not know yet", () => {
    expect(experimentStatusLabel("paused", t)).toBe("Paused");
  });
});
