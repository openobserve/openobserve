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

import { ref } from "vue";
import { beforeEach, describe, expect, it } from "vitest";

import type { Sid } from "./pure";
import { createWalkthroughHost } from "./walkthrough";

describe("createWalkthroughHost", () => {
  beforeEach(() => sessionStorage.clear());

  const host = (sid = ref<Sid | null>("s1" as Sid)) => ({
    sid,
    host: createWalkthroughHost({ sid: () => sid.value, userOrgKey: () => "u:o" }),
  });

  it("opens on one answer and closes when its chip is clicked again", () => {
    const { host: pane } = host();
    pane.toggle("t1");
    expect(pane.turnId.value).toBe("t1");
    pane.toggle("t2");
    expect(pane.turnId.value).toBe("t2");
    pane.toggle("t2");
    expect(pane.turnId.value).toBeNull();
  });

  it("follows a running answer only while open", () => {
    const { host: pane } = host();
    pane.follow("t3");
    expect(pane.turnId.value).toBeNull();
    pane.toggle("t1");
    pane.follow("t3");
    expect(pane.turnId.value).toBe("t3");
  });

  it("shows no pane for another chat, and the same answer again after a reload of the tab", () => {
    const { sid, host: pane } = host();
    pane.toggle("t1");
    sid.value = "s2" as Sid;
    expect(pane.turnId.value).toBeNull();
    const reloaded = host().host;
    expect(reloaded.turnId.value).toBe("t1");
    reloaded.close();
    expect(host().host.turnId.value).toBeNull();
  });

  it("opens on a cited answer and names the step, forgetting it on the next toggle", () => {
    const { host: pane } = host();
    pane.reveal("t2", "c7");
    expect(pane.turnId.value).toBe("t2");
    expect(pane.revealed.value).toEqual({ callId: "c7" });
    pane.reveal("t2", "c7");
    expect(pane.turnId.value).toBe("t2");
    pane.toggle("t2");
    expect(pane.revealed.value).toBeNull();
  });
});
