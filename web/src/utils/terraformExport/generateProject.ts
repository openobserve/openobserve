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

import { assignNames, hclString, HclBody, HclExpr, renderBlock, shellQuote } from "./hcl";
import { PROVIDER_SOURCE, PROVIDER_VERSION } from "@/utils/terraform/provider";
import type { MapContext, SecretType } from "./mappers/shared";
import type { ExportItem, ResourceTypeDef } from "./resourceTypes";

export type IacTool = "terraform" | "tofu";

/** One file of the generated project; `path` is relative to the project directory. */
export interface ProjectFile {
  path: string;
  content: string;
  executable?: boolean;
}

/** A selected type with its items and, keyed by item id, the full objects read for them. */
export interface ProjectSection {
  def: ResourceTypeDef;
  items: readonly ExportItem[];
  objects?: ReadonlyMap<string, unknown>;
}

export interface ProjectInput {
  org: string;
  endpoint: string;
  tool: IacTool;
  sections: readonly ProjectSection[];
}

/** One import target: the resource address and the id the provider imports it by. */
export interface ImportEntry {
  address: string;
  id: string;
}

/** An object whose exported content a person should check, and why. */
export interface ReviewNote {
  address: string;
  reason: string;
}

/** A sensitive input variable a mapper declared instead of writing a secret. */
export interface SecretVariable {
  name: string;
  description: string;
  type: SecretType;
}

export { PROVIDER_SOURCE, PROVIDER_VERSION };

const TOOL_NAMES: Record<IacTool, string> = { terraform: "Terraform", tofu: "OpenTofu" };
const HEAD_FILES = ["providers.tf", "variables.tf", "imports.tf"];
const TAIL_FILES = ["README.md", "import.sh"];

const byAddress = (a: { address: string }, b: { address: string }) =>
  a.address < b.address ? -1 : a.address > b.address ? 1 : 0;

/** The project directory name: the org identifier reduced to characters safe in a path. */
export function projectDirName(org: string): string {
  return `${org.replace(/[^A-Za-z0-9._-]+/g, "_")}-openobserve`;
}

/** Address names of every section's items, keyed by type then item id. */
export function sectionNames(
  sections: readonly ProjectSection[],
): Map<string, Map<string, string>> {
  return new Map(sections.map((section) => [section.def.type, assignNames(section.items)]));
}

/** The section's import targets, ordered by address so the files read alphabetically. */
export function importEntries(
  org: string,
  section: ProjectSection,
  names = assignNames(section.items),
): ImportEntry[] {
  return section.items
    .map((item) => ({
      address: `openobserve_${section.def.type}.${names.get(item.id)}`,
      id: section.def.importId(org, item),
    }))
    .sort(byAddress);
}

export function providersTf(org: string, endpoint: string): string {
  return [
    "terraform {",
    '  required_version = ">= 1.5"',
    "",
    "  required_providers {",
    "    openobserve = {",
    `      source  = ${hclString(PROVIDER_SOURCE)}`,
    `      version = ${hclString(PROVIDER_VERSION)}`,
    "    }",
    "  }",
    "}",
    "",
    "# Credentials come from OPENOBSERVE_USERNAME and OPENOBSERVE_PASSWORD.",
    'provider "openobserve" {',
    `  endpoint = ${hclString(endpoint)}`,
    `  org_id   = ${hclString(org)}`,
    "}",
    "",
  ].join("\n");
}

export function importsTf(entries: readonly ImportEntry[]): string {
  return entries
    .map((entry) =>
      ["import {", `  to = ${entry.address}`, `  id = ${hclString(entry.id)}`, "}", ""].join("\n"),
    )
    .join("\n");
}

export function variablesTf(variables: readonly SecretVariable[]): string {
  return variables
    .map((v) =>
      [
        `variable ${hclString(v.name)} {`,
        `  description = ${hclString(v.description)}`,
        `  type        = ${v.type}`,
        "  sensitive   = true",
        "}",
        "",
      ].join("\n"),
    )
    .join("\n");
}

export function importScript(tool: IacTool, entries: readonly ImportEntry[]): string {
  return [
    "#!/bin/sh",
    `# For ${TOOL_NAMES[tool]} older than 1.5: delete imports.tf and the required_version`,
    "# line in providers.tf, then run this script before the first plan.",
    "set -e",
    "",
    ...entries.map(
      (entry) => `${tool} import ${shellQuote(entry.address)} ${shellQuote(entry.id)}`,
    ),
    "",
  ].join("\n");
}

/** The ordered steps a user runs, shared by the README and the page's run instructions. */
export function runSteps(tool: IacTool, variables: readonly SecretVariable[]) {
  const vars = variables.map((v) => `export TF_VAR_${v.name}='…'`);
  return [
    {
      key: "credentials",
      commands: [
        "export OPENOBSERVE_USERNAME='you@example.com'",
        "export OPENOBSERVE_PASSWORD='…'",
        ...vars,
      ],
    },
    { key: "init", commands: [`${tool} init`] },
    { key: "plan", commands: [`${tool} plan`] },
    { key: "apply", commands: [`${tool} apply`] },
  ] as const;
}

export function readme(
  input: ProjectInput,
  counts: readonly [string, number][],
  variables: readonly SecretVariable[],
  reviews: readonly ReviewNote[] = [],
): string {
  const { tool, org, endpoint } = input;
  const name = TOOL_NAMES[tool];
  const rows = counts.map(([type, count]) => `| \`openobserve_${type}\` | ${count} |`);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  const secretRows = variables.map((v) => `| \`${v.name}\` | ${v.description} |`);
  return [
    `# OpenObserve organization \`${org}\` for ${name}`,
    "",
    `This project describes the objects of organization \`${org}\` at ${endpoint}`,
    `with the \`${PROVIDER_SOURCE}\` provider. Each resource has an \`import\` block in`,
    "`imports.tf`, so the first apply adopts the existing objects instead of creating them.",
    "",
    "| Resource | Objects |",
    "| --- | --- |",
    ...rows,
    "",
    "## Steps",
    "",
    "1. Set the credentials of a user who can read and change these objects:",
    "",
    "   ```sh",
    "   export OPENOBSERVE_USERNAME='you@example.com'",
    "   export OPENOBSERVE_PASSWORD='…'",
    "   ```",
    "",
    `2. Install the provider: \`${tool} init\``,
    `3. Check the plan: \`${tool} plan\`. It should show ${total} to import and nothing`,
    "   to add or destroy. A change it does show is a setting the export could not",
    "   read back exactly; edit the configuration until the plan is clean.",
    `4. Adopt the objects into state: \`${tool} apply\``,
    "",
    "The import blocks in `imports.tf` can be deleted after the apply.",
    `\`import.sh\` runs the same imports with \`${tool} import\` for versions older than 1.5;`,
    "its header says what to change first.",
    "",
    "## Review before committing",
    "",
    "Credentials the API marks as secret become variables. Alert template bodies and",
    "other free-form documents are exported as stored, so check them for keys typed in.",
    ...(reviews.length ? ["", ...reviews.map((r) => `- \`${r.address}\`: ${r.reason}.`)] : []),
    "",
    ...(variables.length
      ? [
          "## Variables",
          "",
          "Each credential the API marks as secret is a sensitive variable in `variables.tf`;",
          "set it with `TF_VAR_<name>` or a `*.auto.tfvars` file that is not committed.",
          "",
          "| Variable | What it holds |",
          "| --- | --- |",
          ...secretRows,
          "",
        ]
      : []),
  ].join("\n");
}

/** Renders every resource block of the sections, collecting the data files and variables they use. */
function renderResources(input: ProjectInput, names: Map<string, Map<string, string>>) {
  const files = new Map<string, ProjectFile>();
  const variables: SecretVariable[] = [];
  const reviews: ReviewNote[] = [];
  const blocks = new Map<string, { address: string; text: string }[]>();
  const ref = (type: string, id: string | null | undefined, attr: string) => {
    const name = id ? names.get(type)?.get(id) : undefined;
    return name ? new HclExpr(`openobserve_${type}.${name}.${attr}`) : undefined;
  };
  for (const { def, items, objects } of input.sections) {
    for (const item of items) {
      const name = names.get(def.type)!.get(item.id)!;
      const ctx: MapContext = {
        org: input.org,
        name,
        ref,
        secret: (suffix, description, type = "string") => {
          const variable = { name: `${def.type}_${name}_${suffix}`, description, type };
          variables.push(variable);
          return new HclExpr(`var.${variable.name}`);
        },
        file: (dir, ext, content) => {
          const path = `${dir}/${name}.${ext}`;
          files.set(path, { path, content });
          return new HclExpr(`file("\${path.module}/${path}")`);
        },
        review: (reason) => reviews.push({ address: `openobserve_${def.type}.${name}`, reason }),
      };
      const body: HclBody = def.map(objects?.get(item.id) ?? item.row ?? {}, ctx);
      const address = `openobserve_${def.type}.${name}`;
      const list = blocks.get(def.tfFile) ?? [];
      list.push({
        address,
        text: renderBlock("resource", [`openobserve_${def.type}`, name], body),
      });
      blocks.set(def.tfFile, list);
    }
  }
  const tfFiles = [...blocks.entries()].map(([path, list]) => ({
    path,
    content: `${list.map((b) => b.text).join("\n\n")}\n`,
  }));
  return { tfFiles, dataFiles: [...files.values()], variables, reviews };
}

const filePathOrder = (a: ProjectFile, b: ProjectFile) => {
  const rank = (path: string) => {
    if (HEAD_FILES.includes(path)) return HEAD_FILES.indexOf(path);
    if (TAIL_FILES.includes(path)) return 100 + TAIL_FILES.indexOf(path);
    return path.includes("/") ? 50 : 10;
  };
  return rank(a.path) - rank(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
};

/** The whole project, in the order the file tree lists it, with the secrets it asks for. */
export function buildProject(input: ProjectInput): {
  files: ProjectFile[];
  variables: SecretVariable[];
  reviews: ReviewNote[];
} {
  const sections = input.sections.filter((section) => section.items.length > 0);
  const scoped = { ...input, sections };
  const names = sectionNames(sections);
  const perSection = sections.map((section) => ({
    type: section.def.type,
    entries: importEntries(input.org, section, names.get(section.def.type)),
  }));
  const allEntries = perSection.flatMap(({ entries }) => entries);
  const { tfFiles, dataFiles, variables, reviews } = renderResources(scoped, names);
  const files: ProjectFile[] = [
    { path: "providers.tf", content: providersTf(input.org, input.endpoint) },
    ...(variables.length ? [{ path: "variables.tf", content: variablesTf(variables) }] : []),
    ...(allEntries.length ? [{ path: "imports.tf", content: importsTf(allEntries) }] : []),
    ...tfFiles,
    ...dataFiles,
    { path: "import.sh", content: importScript(input.tool, allEntries), executable: true },
    {
      path: "README.md",
      content: readme(
        scoped,
        perSection.map(({ type, entries }) => [type, entries.length]),
        variables,
        reviews,
      ),
    },
  ];
  return { files: files.sort(filePathOrder), variables, reviews };
}

export function generateProject(input: ProjectInput): ProjectFile[] {
  return buildProject(input).files;
}
