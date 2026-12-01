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

export const INCIDENT_PHONE_MEDIA = "(max-width: 47.5rem)";
export const phoneEvidencePanels = ["started", "impact", "changed", "cause"] as const;

const prefix = "o2_incident_layout:";
const indexKey = "o2_incident_layout_index";
const limit = 50;

export type IncidentLayout = Record<string, "line" | "expanded">;

function readIndex(storage: Storage): string[] {
  try {
    const value: unknown = JSON.parse(storage.getItem(indexKey) ?? "[]");
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === "string" && key.startsWith(prefix))
      : [];
  } catch {
    return [];
  }
}

function useLayoutKey(storage: Storage, key: string) {
  const keys = [...new Set([key, ...readIndex(storage)])];
  storage.setItem(indexKey, JSON.stringify(keys.slice(0, limit)));
  for (const expired of keys.slice(limit)) storage.removeItem(expired);
}

export function incidentLayoutKey(org: string, user: string, incident: string) {
  return prefix + [org, user, incident].map(encodeURIComponent).join(":");
}

export function readIncidentLayout(key: string): IncidentLayout {
  try {
    const storage = window.localStorage;
    const value: unknown = JSON.parse(storage.getItem(key) ?? "{}");
    useLayoutKey(storage, key);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const entries = Object.entries(value).filter(
      (entry): entry is [string, "line" | "expanded"] =>
        entry[1] === "line" || entry[1] === "expanded",
    );
    return Object.fromEntries(entries);
  } catch {
    return {};
  }
}

export function saveIncidentLayout(key: string, layout: IncidentLayout): void {
  try {
    const storage = window.localStorage;
    if (Object.keys(layout).length) {
      storage.setItem(key, JSON.stringify(layout));
      useLayoutKey(storage, key);
    } else {
      storage.removeItem(key);
      storage.setItem(indexKey, JSON.stringify(readIndex(storage).filter((item) => item !== key)));
    }
  } catch {
    // The in-memory layout remains usable when storage is blocked or full.
  }
}
