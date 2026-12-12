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

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import cassandraCard from "./cassandra";
import type { RichCardStepVariant } from "../types";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "acme-ingest-token-0001" };

describe("cassandraCard", () => {
  it("stays on collector 0.115.1 because the jmx receiver left the Contrib build in 0.154.0", () => {
    const install = cassandraCard(SUBS, gt).steps.find((s) => s.id === "install")!;
    for (const v of install.variants as RichCardStepVariant[])
      expect(v.code.raw).toContain("otelcol-contrib_0.115.1_");
  });
});
