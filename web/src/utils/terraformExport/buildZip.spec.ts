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

import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { buildProjectZip } from "./buildZip";

describe("buildProjectZip", () => {
  it("puts every file under the project directory and keeps import.sh executable", async () => {
    const blob = await buildProjectZip("default-openobserve", [
      { path: "providers.tf", content: "terraform {}\n" },
      { path: "import.sh", content: "#!/bin/sh\n", executable: true },
    ]);
    const zip = await JSZip.loadAsync(blob);
    const files = Object.values(zip.files).filter((f) => !f.dir);
    expect(files.map((f) => f.name).sort()).toEqual([
      "default-openobserve/import.sh",
      "default-openobserve/providers.tf",
    ]);
    expect(await zip.file("default-openobserve/providers.tf")!.async("string")).toBe(
      "terraform {}\n",
    );
    const mode = (name: string) => (Number(zip.file(name)!.unixPermissions) & 0o777).toString(8);
    expect(mode("default-openobserve/import.sh")).toBe("755");
    expect(mode("default-openobserve/providers.tf")).toBe("644");
  });
});
