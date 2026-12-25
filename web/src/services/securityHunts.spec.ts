// Copyright 2026 OpenObserve Inc.

import { beforeEach, describe, expect, it, vi } from "vitest";
import http from "@/services/http";
import securityHunts from "@/services/securityHunts";

vi.mock("@/services/http", () => ({ default: vi.fn() }));

describe("securityHunts service", () => {
  let client: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    client = {
      get: vi.fn().mockResolvedValue({ data: {} }),
      post: vi.fn().mockResolvedValue({ data: {} }),
      put: vi.fn().mockResolvedValue({ data: {} }),
      delete: vi.fn().mockResolvedValue({ data: {} }),
    };
    vi.mocked(http).mockReturnValue(client as any);
  });

  it("promotes a hunt through the case route with its id and the picked bookmarks", async () => {
    await securityHunts.promoteToCase("acme", {
      huntId: "h1",
      bookmarkIds: ["b1", "b3"],
      title: "  Hunt: LOLBins ",
      priority: "P2",
      note: " ",
    });
    expect(client.post).toHaveBeenCalledWith("/api/acme/security/cases", {
      hunt_id: "h1",
      bookmark_ids: ["b1", "b3"],
      title: "Hunt: LOLBins",
      priority: "P2",
    });
  });

  it("adds to an open case and sends every bookmark when none are picked", async () => {
    await securityHunts.promoteToCase("acme", { huntId: "h1", caseId: "c9" });
    expect(client.post).toHaveBeenCalledWith("/api/acme/security/cases", {
      hunt_id: "h1",
      case_id: "c9",
    });
  });

  it("bookmarks an event with its reference, snapshot and a trimmed note", async () => {
    await securityHunts.addBookmark("acme", "h/1", {
      stream: "vpc_flow",
      eventTs: 42,
      fields: { dstaddr: "45.137.21.9" },
      note: " exfil ",
    });
    expect(client.post).toHaveBeenCalledWith("/api/acme/security/hunts/h%2F1/bookmarks", {
      stream: "vpc_flow",
      eventTs: 42,
      eventId: null,
      fields: { dstaddr: "45.137.21.9" },
      note: "exfil",
    });
  });
});
