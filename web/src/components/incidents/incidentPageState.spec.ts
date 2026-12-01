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

import { afterEach, describe, expect, it, vi } from "vitest";
import { createRouter, createWebHistory } from "vue-router";
import {
  incidentListLocation,
  parseIncidentUrl,
  replaceIncidentSubState,
  setIncidentView,
} from "./incidentPageState";

describe("incident URL state", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reads the view and every detail parameter and defaults to Respond", () => {
    const query = {
      view: "investigate",
      run: "run-1",
      hyp: "h2",
      ev: "e3",
      context: "context-1",
      tab: "thread",
      section: "timeline",
    };
    expect(parseIncidentUrl(query)).toEqual(query);
    expect(parseIncidentUrl({})).toEqual({ view: "respond" });
    expect(parseIncidentUrl({ view: "unknown", run: "run-1" })).toEqual({
      view: "respond",
      run: "run-1",
    });
  });

  it("pushes view changes and replaces sub-state in browser history", async () => {
    const initialUrl = window.location.href;
    const initialState = window.history.state;
    const history = createWebHistory();
    const router = createRouter({
      history,
      routes: [{ path: "/incidents/:id", component: { render: () => null } }],
    });
    try {
      await router.push("/incidents/123?org_identifier=my-org&view=respond&run=run-1");
      const pushState = vi.spyOn(window.history, "pushState");
      const replaceState = vi.spyOn(window.history, "replaceState");

      await setIncidentView(router, "investigate");
      expect(pushState).toHaveBeenCalledOnce();
      expect(window.location.search).toContain("view=investigate");

      pushState.mockClear();
      replaceState.mockClear();
      await replaceIncidentSubState(router, { hyp: "h2", run: null });
      expect(pushState).not.toHaveBeenCalled();
      expect(replaceState).toHaveBeenCalledOnce();
      expect(router.currentRoute.value.query).toEqual({
        org_identifier: "my-org",
        view: "investigate",
        hyp: "h2",
      });
    } finally {
      history.destroy();
      window.history.replaceState(initialState, "", initialUrl);
    }
  });

  it("returns to the list with its filters, sort and cursor", () => {
    expect(
      incidentListLocation(
        { q: "checkout", sort: "severity:asc", cursor: "page-2", view: "respond", ev: "e3" },
        "my-org",
      ),
    ).toEqual({
      name: "incidentList",
      query: { org_identifier: "my-org", q: "checkout", sort: "severity:asc", cursor: "page-2" },
    });
  });
});
