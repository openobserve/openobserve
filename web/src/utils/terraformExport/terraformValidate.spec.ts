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

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildProject } from "./generateProject";
import { fixtureSections } from "./__fixtures__/sections";

// Set by scripts/terraform-export-validate.mjs to a directory holding a provider binary built from source.
const PROVIDER_DIR = process.env.TF_EXPORT_PROVIDER_DIR;
const TOOL = process.env.TF_EXPORT_TOOL ?? "terraform";
const OUT_DIR = process.env.TF_EXPORT_OUT_DIR;

/** A partial export without dependencies: references to objects left out must stay literal. */
const PARTIAL_TYPES = ["alert", "composite_alert", "pipeline", "report", "group", "status_page"];

function writeProject(dir: string, sections = fixtureSections()) {
  const { files } = buildProject({
    org: "default",
    endpoint: "https://o2.example.com",
    tool: "terraform",
    sections,
  });
  for (const file of files) {
    const path = join(dir, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
  return files;
}

describe("generated project from realistic fixtures", () => {
  it("covers every exported type with a resource and an import", () => {
    const dir = mkdtempSync(join(tmpdir(), "tf-export-"));
    try {
      const files = writeProject(dir);
      const imports = files.find((f) => f.path === "imports.tf")!.content;
      const resources = files
        .filter((f) => f.path.endsWith(".tf"))
        .map((f) => f.content)
        .join("\n");
      for (const to of imports.matchAll(/to = (\S+)/g)) {
        const [type, name] = to[1].split(".");
        expect(resources).toContain(`resource "${type}" "${name}"`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!PROVIDER_DIR).each([
    ["the full export", () => fixtureSections()],
    [
      "a partial export without dependencies",
      () =>
        fixtureSections("default", PARTIAL_TYPES).map((section) => ({
          ...section,
          items: section.items.slice(0, 1),
        })),
    ],
  ])(`passes ${TOOL} init and validate for %s`, (_name, sections) => {
    const dir = mkdtempSync(join(tmpdir(), "tf-export-"));
    try {
      writeProject(dir, sections());
      if (OUT_DIR) writeProject(OUT_DIR, sections());
      const rc = join(dir, "dev.tfrc");
      writeFileSync(
        rc,
        `provider_installation {\n  dev_overrides {\n    "openobserve/openobserve" = "${PROVIDER_DIR}"\n  }\n  direct {}\n}\n`,
      );
      const env = { ...process.env, TF_CLI_CONFIG_FILE: rc, TF_IN_AUTOMATION: "1" };
      const run = (args: string[]) =>
        execFileSync(TOOL, args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" });
      run(["init", "-backend=false", "-input=false"]);
      const out = run(["validate", "-no-color"]);
      console.log(out);
      expect(out).toContain("Success");
      const fmt = run(["fmt", "-check", "-recursive", "-list=true"]);
      expect(fmt.trim()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes literal ids for references to objects outside a partial export", () => {
    const { files } = buildProject({
      org: "default",
      endpoint: "https://o2.example.com",
      tool: "terraform",
      sections: fixtureSections("default", PARTIAL_TYPES),
    });
    const all = files.map((f) => f.content).join("\n");
    for (const type of [
      "alert_destination",
      "alert_template",
      "folder",
      "function",
      "dashboard",
      "role",
      "synthetic",
    ])
      expect(all).not.toContain(`openobserve_${type}.`);
    expect(all).toContain('"slack-platform"');
  });
});
