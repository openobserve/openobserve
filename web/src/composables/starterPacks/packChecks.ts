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

// One surface checks its packs side by side, so those share an org; a full check runs alone in it.
const packChecks = new Map<string, Set<Promise<void>>>();
const fullChecks = new Map<string, Promise<boolean>>();
let steps = 0;

/** Orders a pack's checks and previews, which a clock could stamp the same. */
export const nextStep = () => (steps += 1);

/** Runs a check of every pack once the org's running ones end; a second caller joins the first. */
export const runFullCheck = (org: string, run: () => Promise<boolean>): Promise<boolean> => {
  const running = fullChecks.get(org);
  if (running) return running;
  const check = Promise.all(packChecks.get(org) ?? [])
    .then(run)
    .finally(() => fullChecks.delete(org));
  fullChecks.set(org, check);
  return check;
};

/** Waits out a full check, then holds the next one back until the returned function is called. */
export const startPackCheck = async (org: string): Promise<() => void> => {
  while (fullChecks.has(org)) await fullChecks.get(org)!.catch(() => {});
  let end!: () => void;
  const check = new Promise<void>((resolve) => (end = resolve));
  const checks = packChecks.get(org) ?? new Set();
  packChecks.set(org, checks.add(check));
  return () => {
    checks.delete(check);
    end();
  };
};
