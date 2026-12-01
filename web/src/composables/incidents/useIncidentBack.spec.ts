import { describe, expect, it } from "vitest";
import { incidentBackPath } from "./useIncidentBack";

describe("incidentBackPath", () => {
  it("keeps the same incident's Respond state in the current org", () => {
    const back = "/incidents/id?org_identifier=checkout&view=respond&run=r&context=c&ev=2";
    expect(incidentBackPath("id", "checkout", back)).toBe(back);
  });

  it.each([
    undefined,
    "https://app.example/incidents/id",
    "//app.example/incidents/id",
    "/incidents/id-other?view=respond",
    "/incidents/id/other",
    "/incidents/id/../another",
    "/incidents/id?org_identifier=other",
    "/incidents/id?org_identifier=checkout&org_identifier=other",
    "/incidents/id?%6frg_identifier=other",
  ])("uses the incident path when the return target is %s", (back) => {
    expect(incidentBackPath("id", "checkout", back)).toBe("/incidents/id");
  });
});
