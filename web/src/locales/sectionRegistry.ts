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

// No imports: a section chunk can then load before the i18n instance exists without an import cycle.
type Messages = Record<string, unknown>;

type Sink = (messages: Messages, name: string) => void;

let sink: Sink | null = null;
const queued: Parameters<Sink>[] = [];

/** en-US sections whose build-time chunk has run (scripts/localeSplitPlugin.ts). */
export const loadedLocaleSections = new Set<string>();

/** Called by each en-US section chunk; merges into en-us at once, or when the i18n instance is created. */
export const addLocaleSection = (name: string, messages: Messages): void => {
  loadedLocaleSections.add(name);
  if (sink) sink(messages, name);
  else queued.push([messages, name]);
};

export const setLocaleSectionSink = (next: Sink): void => {
  sink = next;
  for (const section of queued.splice(0)) next(...section);
};
