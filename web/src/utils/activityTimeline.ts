// Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/** One feed row: a lone event, or every step of one run folded together where the run began. */
export type ActivityRow<E> =
  { kind: "event"; event: E } | { kind: "run"; key: string; steps: E[]; ordinal: number };

type ActivityRun<E> = Extract<ActivityRow<E>, { kind: "run" }>;

const AVATAR_COLORS = [
  "var(--color-error-500)",
  "var(--color-amber-500)",
  "var(--color-ai-accent)",
  "var(--color-blue-500)",
  "var(--color-success-500)",
  "var(--color-purple-500)",
  "var(--color-cyan-500)",
  "var(--color-orange-500)",
  "var(--color-teal-500)",
  "var(--color-indigo-500)",
];

/** Deterministic avatar tint from a username's first character. Shared by every
 * ActivityTimeline consumer so the same person gets the same color everywhere. */
export const getActivityAvatarColor = (username: string): string => {
  const firstChar = username.charAt(0).toUpperCase();
  const charCode = firstChar.charCodeAt(0);
  return AVATAR_COLORS[charCode % AVATAR_COLORS.length];
};

/** Rows in feed order; events sharing a run key fold into one run row, numbered in the order runs began. */
export const activityRows = <E>(
  events: readonly E[],
  runKeyOf?: (event: E) => string | null,
): ActivityRow<E>[] => {
  const rows: ActivityRow<E>[] = [];
  const runs = new Map<string, ActivityRun<E>>();
  for (const event of events) {
    const key = runKeyOf?.(event) ?? null;
    const run = key === null ? undefined : runs.get(key);
    if (key === null) rows.push({ kind: "event", event });
    else if (run) run.steps.push(event);
    else {
      const started: ActivityRun<E> = { kind: "run", key, steps: [event], ordinal: runs.size };
      runs.set(key, started);
      rows.push(started);
    }
  }
  return rows;
};
