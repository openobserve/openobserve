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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import type { IncidentWithAlerts } from "@/services/incidents";
import { useIncidentThreadOpen } from "./useIncidentThreadOpen";

const screen = vi.hoisted(() => ({ wide: null as unknown as { value: boolean } }));
vi.mock("@/composables/useBreakpoint", async () => {
  const vue = await import("vue");
  screen.wide = vue.ref(true);
  return { default: () => ({ lgUp: screen.wide }) };
});

const incident = (over: Record<string, unknown> = {}) =>
  ref({ id: "1", rca: { run_id: "run-1" }, ...over } as unknown as IncidentWithAlerts);

describe("useIncidentThreadOpen", () => {
  const stored = new Map<string, string>();

  beforeEach(() => {
    stored.clear();
    screen.wide.value = true;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => void stored.set(key, value),
    });
  });

  it("is open on a wide page once the incident has a run or a case", () => {
    expect(useIncidentThreadOpen(incident()).value).toBe(true);
    expect(useIncidentThreadOpen(incident({ rca: null, linked_ids: ["case-1"] })).value).toBe(true);
    expect(useIncidentThreadOpen(incident({ rca: null })).value).toBe(false);
    expect(useIncidentThreadOpen(ref(null)).value).toBe(false);
  });

  it("remembers that it was closed for the next incident, until it is opened again", () => {
    useIncidentThreadOpen(incident()).value = false;
    const next = useIncidentThreadOpen(incident({ id: "2" }));
    expect(next.value).toBe(false);
    next.value = true;
    expect(useIncidentThreadOpen(incident({ id: "3" })).value).toBe(true);
  });

  it("starts closed on a narrow page, and what the reader does there is not remembered", async () => {
    screen.wide.value = false;
    const open = useIncidentThreadOpen(incident());
    expect(open.value).toBe(false);
    open.value = true;
    expect(open.value).toBe(true);
    open.value = false;

    screen.wide.value = true;
    await nextTick();
    expect(open.value).toBe(true);
    expect(stored.size).toBe(0);
  });

  it("works when the browser refuses storage", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    const open = useIncidentThreadOpen(incident());
    expect(open.value).toBe(true);
    open.value = false;
    expect(open.value).toBe(false);
  });
});
