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
import {
  buildProject,
  generateProject,
  importEntries,
  importScript,
  importsTf,
  projectDirName,
  providersTf,
  type ProjectInput,
} from "./generateProject";
import { RESOURCE_TYPES, type ResourceTypeDef } from "./resourceTypes";
import { fixtureSections } from "./__fixtures__/sections";

const def = (type: string): ResourceTypeDef => RESOURCE_TYPES.find((d) => d.type === type)!;

const input = (tool: ProjectInput["tool"] = "terraform"): ProjectInput => ({
  org: "default",
  endpoint: "https://o2.example.com",
  tool,
  sections: [
    {
      def: def("alert"),
      items: [
        { id: "a2", name: "Disk full", folder: "ops" },
        { id: "a1", name: "High error rate", folder: "default" },
      ],
    },
    {
      def: def("function"),
      items: [
        {
          id: "redact_email",
          name: "redact_email",
          row: { name: "redact_email", function: ".x = 1\n.", params: "row", transType: 0 },
        },
      ],
    },
    { def: def("dashboard"), items: [] },
  ],
});

describe("projectDirName", () => {
  it("keeps a plain org identifier", () => {
    expect(projectDirName("default")).toBe("default-openobserve");
  });

  it("replaces characters unsafe in a path", () => {
    expect(projectDirName("a/b c")).toBe("a_b_c-openobserve");
  });
});

describe("providersTf", () => {
  it("pins the provider and the tool version and names the instance", () => {
    expect(providersTf("default", "https://o2.example.com")).toBe(
      [
        "terraform {",
        '  required_version = ">= 1.5"',
        "",
        "  required_providers {",
        "    openobserve = {",
        '      source  = "openobserve/openobserve"',
        '      version = "~> 1.8"',
        "    }",
        "  }",
        "}",
        "",
        "# Credentials come from OPENOBSERVE_USERNAME and OPENOBSERVE_PASSWORD.",
        'provider "openobserve" {',
        '  endpoint = "https://o2.example.com"',
        '  org_id   = "default"',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("never writes credentials", () => {
    expect(providersTf("default", "https://x")).not.toMatch(/username\s*=|password\s*=/);
  });

  it("escapes an org identifier", () => {
    expect(providersTf('we"ird${x}', "https://x")).toContain('org_id   = "we\\"ird$${x}"');
  });
});

describe("import entries and files", () => {
  it("addresses each object and builds its import id", () => {
    expect(importEntries("default", input().sections[0])).toEqual([
      { address: "openobserve_alert.disk_full", id: "default/ops/a2" },
      { address: "openobserve_alert.high_error_rate", id: "default/a1" },
    ]);
  });

  it("writes one import block per object", () => {
    expect(
      importsTf([
        { address: "openobserve_alert.disk_full", id: "default/ops/a2" },
        { address: "openobserve_alert.high_error_rate", id: "default/a1" },
      ]),
    ).toBe(
      [
        "import {",
        "  to = openobserve_alert.disk_full",
        '  id = "default/ops/a2"',
        "}",
        "",
        "import {",
        "  to = openobserve_alert.high_error_rate",
        '  id = "default/a1"',
        "}",
        "",
      ].join("\n"),
    );
  });

  it("quotes every argument of import.sh", () => {
    const script = importScript("terraform", [
      { address: "openobserve_function.it_s", id: "default/it's" },
    ]);
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).toContain("set -e");
    expect(script).toContain("terraform import 'openobserve_function.it_s' 'default/it'\\''s'");
  });

  it("uses tofu for OpenTofu", () => {
    const script = importScript("tofu", [{ address: "openobserve_group.sre", id: "default/sre" }]);
    expect(script).toContain("tofu import 'openobserve_group.sre' 'default/sre'");
    expect(script).not.toMatch(/^terraform /m);
  });
});

describe("generateProject", () => {
  it("lists providers.tf, imports.tf, one file per area, data files, README.md and import.sh", () => {
    const files = generateProject(input());
    expect(files.map((f) => f.path)).toEqual([
      "providers.tf",
      "imports.tf",
      "alerts.tf",
      "functions.tf",
      "functions/redact_email.vrl",
      "README.md",
      "import.sh",
    ]);
    expect(files.find((f) => f.path === "import.sh")?.executable).toBe(true);
    expect(files.filter((f) => f.executable)).toHaveLength(1);
  });

  it("puts every import in import.sh", () => {
    const script = generateProject(input()).find((f) => f.path === "import.sh")!.content;
    expect(script.match(/^terraform import /gm)).toHaveLength(3);
  });

  it.each([
    ["terraform", "Terraform"],
    ["tofu", "OpenTofu"],
  ] as const)("writes a %s README", (tool, name) => {
    const readme = generateProject(input(tool)).find((f) => f.path === "README.md")!.content;
    expect(readme).toContain(`for ${name}`);
    expect(readme).toContain("OPENOBSERVE_USERNAME");
    expect(readme).toContain("OPENOBSERVE_PASSWORD");
    expect(readme).toContain(`\`${tool} init\``);
    expect(readme).toContain(`\`${tool} plan\`. It should show 3 to import`);
    expect(readme).toContain(`\`${tool} apply\``);
    expect(readme).toContain("| `openobserve_alert` | 2 |");
    expect(readme).not.toContain("openobserve_dashboard");
    const other = tool === "terraform" ? "tofu" : "terraform";
    expect(readme).not.toContain(`\`${other} `);
  });

  it("changes only README and import.sh with the tool", () => {
    const tf = generateProject(input("terraform"));
    const tofu = generateProject(input("tofu"));
    const differing = tf
      .filter((file, i) => file.content !== tofu[i].content)
      .map((file) => file.path);
    expect(differing).toEqual(["README.md", "import.sh"]);
  });

  it("writes no secret of the realistic fixtures into any file", () => {
    const all = generateProject({ ...input(), sections: fixtureSections() })
      .map((f) => f.content)
      .join("\n");
    for (const secret of ["o2iat_secret", "Token abc", "Splunk xyz", "T000/B000", '"secret"'])
      expect(all).not.toContain(secret);
    expect(all).toContain("var.alert_destination_pagerduty_webhook_headers");
    expect(all).toContain("var.alert_destination_slack_platform_url");
    expect(all).toContain("var.synthetic_homepage_auth_password");
    expect(all).toContain("var.status_page_example_status_password");
  });

  it("declares every referenced variable as sensitive and lists it in the README", () => {
    const { files, variables } = buildProject({ ...input(), sections: fixtureSections() });
    const vars = files.find((f) => f.path === "variables.tf")!.content;
    const readme = files.find((f) => f.path === "README.md")!.content;
    for (const v of variables) {
      expect(vars).toContain(`variable "${v.name}" {`);
      expect(readme).toContain(`\`${v.name}\``);
    }
    expect(vars.match(/sensitive {3}= true/g)).toHaveLength(variables.length);
  });

  it("references exported objects by address and leaves the rest as names", () => {
    const sections = fixtureSections("default", ["alert", "alert_destination"]);
    const alerts = generateProject({ ...input(), sections }).find((f) => f.path === "alerts.tf")!;
    expect(alerts.content).toContain("openobserve_alert_destination.slack_platform.name");
    expect(alerts.content).toContain('template = "slack"');
    expect(alerts.content).toContain('folder_id   = "team_alerts"');
  });

  it("writes dashboards, functions and document templates as data files read with file()", () => {
    const files = generateProject({ ...input(), sections: fixtureSections() });
    const paths = files.map((f) => f.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        "dashboards/checkout_overview.json",
        "functions/redact_email.vrl",
        "functions/uppercase.js",
        "templates/slack.json",
      ]),
    );
    const dash = JSON.parse(
      files.find((f) => f.path === "dashboards/checkout_overview.json")!.content,
    );
    expect(dash.title).toBe("Checkout overview");
    const tf = files.find((f) => f.path === "dashboards.tf")!.content;
    expect(tf).toContain(
      'dashboard_json = file("${path.module}/dashboards/checkout_overview.json")',
    );
  });
});
