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

export type RedactionPolicy = "Redact" | "DropField" | "Hash";
export type RedactionApplyAt = "AtSearch" | "AtIngestion" | "Both";

export type RedactionDetectAt = "AtSearch" | "AtIngestion";

/** The server takes one value, so both boxes ticked is "Both". */
export const applyAtOf = (detectAt: readonly RedactionDetectAt[]): RedactionApplyAt =>
  detectAt.includes("AtSearch") && detectAt.includes("AtIngestion") ? "Both" : detectAt[0];

export interface OrgPattern {
  id: string;
  name: string;
  pattern: string;
}

export interface RedactionRequest {
  stream: string;
  field: string;
  patternName: string;
  patternId: string;
  patternRegex: string;
  policy: RedactionPolicy;
  applyAt: RedactionApplyAt;
}

export interface RedactionTransport {
  listPatterns: () => Promise<OrgPattern[]>;
  createPattern: (name: string, regex: string) => Promise<void>;
  addAssociation: (stream: string, association: Record<string, string>) => Promise<void>;
}

/** Pattern names may not hold ":"; a name the org uses for another regex gets a suffix. */
export function patternNameFor(name: string, regex: string, existing: OrgPattern[]): string {
  const base = (name || "advisor pattern").replace(/:/g, "-");
  let candidate = base;
  for (let n = 2; existing.some((p) => p.name === candidate && p.pattern !== regex); n++) {
    candidate = `${base} ${n}`;
  }
  return candidate;
}

/** A finding from the Advisor's own list names no org pattern, so one is created first. */
export async function configureRedaction(req: RedactionRequest, api: RedactionTransport) {
  let pattern: OrgPattern | undefined;
  if (req.patternId) {
    pattern = { id: req.patternId, name: req.patternName, pattern: req.patternRegex };
  } else {
    const existing = await api.listPatterns();
    pattern = existing.find((p) => p.pattern === req.patternRegex);
    if (!pattern) {
      const name = patternNameFor(req.patternName, req.patternRegex, existing);
      await api.createPattern(name, req.patternRegex);
      pattern = (await api.listPatterns()).find((p) => p.name === name);
      if (!pattern) throw new Error(`pattern ${name} was not found after it was created`);
    }
  }
  await api.addAssociation(req.stream, {
    field: req.field,
    pattern_name: pattern.name,
    pattern_id: pattern.id,
    pattern: pattern.pattern,
    description: "",
    policy: req.policy,
    apply_at: req.applyAt,
  });
  return pattern;
}
