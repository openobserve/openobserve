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

import type { ProjectFile } from "./generateProject";

/** A row of the project's file tree: a folder with its children, or a file. */
export type FileTreeNode =
  | { kind: "folder"; name: string; path: string; children: FileTreeNode[]; size: number }
  | { kind: "file"; name: string; path: string; size: number };

const encoder = new TextEncoder();

/** The file's size in bytes as written to the zip. */
export function fileSize(file: ProjectFile): number {
  return encoder.encode(file.content).length;
}

/** Files nested under their folders, folders first; files keep the order they are given in. */
export function buildFileTree(files: readonly ProjectFile[]): FileTreeNode[] {
  const root: FileTreeNode[] = [];
  const folders = new Map<string, Extract<FileTreeNode, { kind: "folder" }>>();
  for (const file of files) {
    const parts = file.path.split("/");
    let level = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join("/");
      let folder = folders.get(path);
      if (!folder) {
        folder = { kind: "folder", name: parts[i], path, children: [], size: 0 };
        folders.set(path, folder);
        level.push(folder);
      }
      level = folder.children;
    }
    const size = fileSize(file);
    level.push({ kind: "file", name: parts[parts.length - 1], path: file.path, size });
    for (let i = 1; i < parts.length; i++) folders.get(parts.slice(0, i).join("/"))!.size += size;
  }
  const sort = (nodes: FileTreeNode[]) => {
    nodes.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "folder" ? -1 : 1));
    for (const node of nodes) if (node.kind === "folder") sort(node.children);
  };
  sort(root);
  return root;
}

export function languageOf(path: string): string {
  if (path.endsWith(".tf")) return "hcl";
  if (path.endsWith(".json")) return "json";
  if (path.endsWith(".sh")) return "bash";
  if (path.endsWith(".md")) return "markdown";
  if (path.endsWith(".js")) return "javascript";
  return "plaintext";
}
