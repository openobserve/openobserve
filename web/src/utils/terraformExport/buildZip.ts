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

const FILE_MODE = 0o644;
const EXECUTABLE_MODE = 0o755;

/** The project as a zip with every file under `dir/`; jszip loads on demand so the page chunk stays small. */
export async function buildProjectZip(dir: string, files: readonly ProjectFile[]): Promise<Blob> {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  const folder = zip.folder(dir)!;
  for (const file of files) {
    folder.file(file.path, file.content, {
      unixPermissions: file.executable ? EXECUTABLE_MODE : FILE_MODE,
    });
  }
  // UNIX platform is what makes unzip honour the permissions, so import.sh stays executable.
  return zip.generateAsync({ type: "blob", platform: "UNIX", compression: "DEFLATE" });
}
