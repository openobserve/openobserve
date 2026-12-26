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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityIntelMatch from "@/services/securityIntelMatch";
import { okResponse } from "@/views/Security/__fixtures__/securityFixtures";
import { intelObservables } from "@/utils/security/intelMatch";

vi.mock("@/services/securityIntelMatch", () => ({ default: { lookup: vi.fn() } }));

import SecurityIntelMatchPanel from "./SecurityIntelMatchPanel.vue";

const AT = 1_766_000_000_000_000;
let wrapper: VueWrapper | null = null;

const snapshot = (truncated = 0) => ({
  ready: true,
  indicators: 12,
  truncated,
  built_at: AT,
  min_confidence: 50,
});

const mountPanel = async (props: Record<string, unknown>) => {
  wrapper = mount(SecurityIntelMatchPanel, {
    props: { org: "acme", ...props },
    global: { plugins: [withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityIntelMatchPanel", () => {
  it("looks up the row's observables and lists each source's hit, most confident first", async () => {
    vi.mocked(securityIntelMatch.lookup).mockResolvedValue(
      okResponse({
        matches: [
          {
            value: "203.0.113.7",
            indicator: "203.0.113.0/24",
            indicator_kind: "cidr",
            source_kind: "list",
            source: "ioc_c2",
            source_id: "ioc_c2",
            confidence: 60,
            severity: "high",
            tlp: "clear",
            first_seen: AT,
            last_seen: null,
          },
          {
            value: "45.137.21.9",
            indicator: "45.137.21.9",
            indicator_kind: "ip",
            source_kind: "feed",
            source: "URLhaus",
            source_id: "f1",
            confidence: 90,
            severity: "high",
            tlp: "green",
            first_seen: AT - 1,
            last_seen: AT,
          },
        ],
        snapshot: snapshot(),
      }) as never,
    );
    const w = await mountPanel({
      row: { dst_endpoint_ip: "45.137.21.9", src_endpoint_ip: "203.0.113.7", class_uid: 4001 },
    });
    expect(securityIntelMatch.lookup).toHaveBeenCalledWith("acme", ["203.0.113.7", "45.137.21.9"]);
    const first = w.find('[data-test="security-intel-match-hit-0"]');
    expect(first.text()).toContain("45.137.21.9");
    expect(first.text()).toContain("Confidence 90");
    expect(w.find('[data-test="security-intel-match-tlp-0"]').text()).toBe("TLP green");
    expect(w.find('[data-test="security-intel-match-source-0"]').text()).toContain("Feed");
    expect(w.find('[data-test="security-intel-match-source-0"]').text()).toContain("URLhaus");
    const second = w.find('[data-test="security-intel-match-hit-1"]');
    expect(second.text()).toContain("203.0.113.0/24");
    expect(second.text()).toContain("Seen as 203.0.113.7");
    expect(w.find('[data-test="security-intel-match-truncated"]').exists()).toBe(false);
  });

  it("says when nothing matched and when the budget left indicators out", async () => {
    vi.mocked(securityIntelMatch.lookup).mockResolvedValue(
      okResponse({ matches: [], snapshot: snapshot(400000) }) as never,
    );
    const w = await mountPanel({ values: ["win-fin-07", "dave@corp.example"] });
    expect(securityIntelMatch.lookup).toHaveBeenCalledWith("acme", [
      "win-fin-07",
      "dave@corp.example",
    ]);
    expect(w.find('[data-test="security-intel-match-none"]').text()).toContain(
      "the lookup was incomplete",
    );
    expect(w.find('[data-test="security-intel-match-truncated"]').text()).toContain("400000");
  });

  it("says which values it never checked instead of claiming none matched", async () => {
    vi.mocked(securityIntelMatch.lookup).mockResolvedValue(
      okResponse({ matches: [], snapshot: snapshot() }) as never,
    );
    const values = Array.from({ length: 101 }, (_, i) => `10.0.${Math.floor(i / 256)}.${i % 256}`);
    const w = await mountPanel({ values });
    expect(vi.mocked(securityIntelMatch.lookup).mock.calls[0][1]).toHaveLength(100);
    expect(w.find('[data-test="security-intel-match-left-out"]').text()).toContain("1 more value");
    expect(w.find('[data-test="security-intel-match-none"]').text()).toContain(
      "the lookup was incomplete",
    );
  });

  it("claims no match only for a complete lookup", async () => {
    vi.mocked(securityIntelMatch.lookup).mockResolvedValue(
      okResponse({ matches: [], snapshot: snapshot() }) as never,
    );
    const w = await mountPanel({ values: ["win-fin-07"] });
    expect(w.find('[data-test="security-intel-match-none"]').text()).toBe(
      "No list or feed holds these values.",
    );
  });

  it("stays out of the way when the row holds nothing to look up", async () => {
    const w = await mountPanel({ row: { class_uid: 4001, message: "hello" } });
    expect(securityIntelMatch.lookup).not.toHaveBeenCalled();
    expect(w.find('[data-test="security-intel-match-panel"]').exists()).toBe(false);
  });

  it("shows the server's refusal", async () => {
    vi.mocked(securityIntelMatch.lookup).mockRejectedValue({
      response: { data: { message: "Threat-intel matches need the Security read permission" } },
    });
    const w = await mountPanel({ values: ["45.137.21.9"] });
    expect(w.find('[data-test="security-intel-match-error"]').text()).toContain("Security read");
  });
});

describe("intelObservables", () => {
  it("reads flattened arrays, hash objects, group labels and dedups", () => {
    const row = {
      process_file_hashes: '[{"algorithm":"SHA-256","value":"abc123"}]',
      email_to: '["a@x.example","b@x.example"]',
      group_label: "dst_endpoint_ip=45.137.21.9, user=dave",
      dst_endpoint_ip: "45.137.21.9",
    };
    expect(intelObservables(row, ["win-fin-07"])).toEqual([
      "win-fin-07",
      "45.137.21.9",
      "abc123",
      "a@x.example",
      "b@x.example",
      "dave",
    ]);
    expect(intelObservables(null)).toEqual([]);
  });
});
