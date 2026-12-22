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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import i18n from "@/locales";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import SupportSessions from "./SupportSessions.vue";
import SupportSessionApproveDialog from "./SupportSessionApproveDialog.vue";
import SupportSessionActionDialog from "./SupportSessionActionDialog.vue";
import { clockTime } from "@/utils/supportSession";

const { mockToast, client, http, audit } = vi.hoisted(() => {
  const client = { get: vi.fn(), post: vi.fn(), delete: vi.fn() };
  return {
    mockToast: vi.fn(),
    client,
    http: vi.fn(() => client),
    audit: { rows: [] as any[], lastActive: [] as any[], partial: false, reads: 0 },
  };
});

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: mockToast }));
vi.mock("@/services/http", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  default: http,
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: ({ queryReq: { query } }: any, on: any) => {
      audit.reads++;
      const hits = query.sql.includes("max(_timestamp)")
        ? audit.lastActive
        : audit.rows
            .filter((r) => r._timestamp >= query.start_time && r._timestamp < query.end_time)
            .sort((a, b) => b._timestamp - a._timestamp)
            .slice(query.from, query.from + query.size);
      on.data(null, { type: "search_response_hits", content: { results: { hits } } });
      on.complete(null, { type: "end", partial: audit.partial });
    },
  }),
}));

const ME = "priya@example.com";
const HOUR_US = 3600 * 1_000_000;
const inHours = (h: number) => Date.now() * 1000 + h * HOUR_US;
const ROUTE = "/api/_meta/support_sessions";

const request = (id: string, state: string, email = ME, extra: object = {}) => ({
  id,
  email,
  org: "northwind",
  reason: "Ticket 4821: ingestion stalls",
  state,
  hours: state === "pending" ? null : 2,
  expires_at: inHours(1),
  ...extra,
});

// One handler row of request `id`, `hours` from now.
const auditRow = (id: string, step: string, hours: number, email = ME, extra: object = {}) => ({
  _timestamp: inHours(hours),
  user_email: email,
  http_method: step === "end" ? "DELETE" : "POST",
  http_path:
    step === "create" ? ROUTE : step === "end" ? `${ROUTE}/${id}` : `${ROUTE}/${id}/${step}`,
  http_body: JSON.stringify({ org: "northwind", reason: "Ticket 4840", expires_at: inHours(-1) }),
  object_type: "support_session",
  object_id: id,
  ...extra,
});

const refusal = (status: number, code: string, message: string) =>
  Object.assign(new Error(message), { response: { status, data: { code, message } } });

let listAnswer: () => Promise<any>;

const answerList = (requests: object[], canApprove = true, canEnd = true) => {
  listAnswer = () =>
    Promise.resolve({ data: { requests, can_approve: canApprove, can_end: canEnd } });
};

// Covers OTable's skeleton hold, which otherwise hides rows that already landed.
const settle = async () => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 10));
    await flushPromises();
  }
};

let wrapper: VueWrapper | null = null;

const mountPage = async () => {
  const store = createStore({
    state: {
      userInfo: { email: ME },
      zoConfig: { meta_org: "_meta" },
      selectedOrganization: { identifier: "_meta" },
    },
  });
  wrapper = mount(SupportSessions, {
    attachTo: document.body,
    global: { plugins: [i18n, store, withQueryClient()], stubs: { OTooltip: true } },
  });
  await settle();
  return wrapper;
};

const rowText = (w: VueWrapper, table: string) =>
  w.find(`[data-test="support-sessions-${table}-table"]`).text();

describe("SupportSessions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    audit.rows = [];
    audit.lastActive = [];
    audit.partial = false;
    audit.reads = 0;
    answerList([]);
    client.get.mockImplementation((url: string) =>
      url.startsWith(ROUTE)
        ? listAnswer()
        : Promise.resolve({ data: { data: [{ identifier: "northwind", name: "Northwind" }] } }),
    );
    client.post.mockResolvedValue({ data: {} });
    client.delete.mockResolvedValue({ data: {} });
  });

  afterEach(() => {
    vi.useRealTimers();
    wrapper?.unmount();
    wrapper = null;
  });

  it.each([
    { state: "pending", chip: "Waiting for approval", action: "Approve", own: false },
    { state: "approved", chip: "Approved · 2 h", action: "Start session", own: true },
    { state: "active", chip: "Active", action: "End", own: false },
    { state: "ended", chip: "Ended", action: "Request again", own: true },
    { state: "signed out", chip: "last active", action: "Request again", own: true },
  ])("a $state row shows its chip and its action", async ({ state, chip, action, own }) => {
    const email = own ? ME : "lena@example.com";
    if (state === "ended") {
      answerList([], false, false);
      audit.rows = [auditRow("sr-9", "end", -2, email), auditRow("sr-9", "create", -3, email)];
    } else if (state === "signed out") {
      // No end row: last active 25 h ago, but it may have closed by its expiry 20 h ago.
      answerList([], false, false);
      const session = { agent_session_id: "0123456789abcdef" };
      const started = { ...session, http_body: JSON.stringify({ expires_at: inHours(-20) }) };
      audit.rows = [
        auditRow("sr-9", "start", -26, email, started),
        auditRow("sr-9", "create", -27),
      ];
      audit.lastActive = [{ ...session, last_at: inHours(-25) }];
      chip = `last active ${clockTime(inHours(-25), Date.now(), "en-US")}`;
    } else {
      answerList([request("sr-1", state, email)]);
    }
    const w = await mountPage();
    const table = ["ended", "signed out"].includes(state) ? "closed" : "open";
    expect(rowText(w, table)).toContain(chip);
    expect(rowText(w, table)).toContain(action);
    expect(rowText(w, table)).toContain("Northwind");
  });

  it.each([
    { viewer: "approver", canApprove: true, first: "Waiting for approval" },
    { viewer: "requester", canApprove: false, first: "Approved · 2 h" },
  ])("an $viewer sees the rows they act on first", async ({ canApprove, first }) => {
    answerList(
      [request("sr-1", "active"), request("sr-2", "pending"), request("sr-3", "approved")],
      canApprove,
      false,
    );
    const w = await mountPage();
    const chips = w.findAll('[data-test^="support-sessions-state-"]').map((c) => c.text());
    expect(chips[0]).toBe(first);
  });

  it("Closed reads the audit trail past its first page", async () => {
    answerList([], false, false);
    // Page 1 ends on a timestamp the session's create row shares, so it sits on page 2.
    const top = inHours(-1);
    const boundary = top - 998;
    const layerRows = Array.from({ length: 999 }, (_, i) => ({
      _timestamp: top - i,
      http_path: `${ROUTE}?row=${i}`,
    }));
    audit.rows = [auditRow("sr-9", "end", -0.5), ...layerRows];
    audit.rows.push({ ...auditRow("sr-9", "create", 0), _timestamp: boundary });
    const w = await mountPage();
    expect(rowText(w, "closed")).toContain("Ended");
  });

  it("approve and end send their method, route and body", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    answerList([
      request("sr-1", "pending", "lena@example.com"),
      request("sr-3", "active", "ken@example.com"),
    ]);
    const w = await mountPage();

    await w.find('[data-test="support-sessions-approve-sr-1"]').trigger("click");
    await w.findComponent(SupportSessionApproveDialog).props("submit")(2);
    expect(client.post).toHaveBeenCalledWith(
      `${ROUTE}/sr-1/approve`,
      { hours: 2 },
      expect.anything(),
    );

    answerList([request("sr-1", "pending", "lena@example.com")]);
    await w.find('[data-test="support-sessions-end-sr-3"]').trigger("click");
    await w.findComponent(SupportSessionActionDialog).props("submit")();
    expect(client.delete).toHaveBeenCalledWith(`${ROUTE}/sr-3`, expect.anything());
    await settle();
    const closedCount = () => w.find('[data-test="support-sessions-closed-count"]').text();
    expect(closedCount()).toBe("1");
    // A page left open past the audit window drops the row it ended, as the audit read does.
    vi.setSystemTime(Date.now() + (25 * HOUR_US) / 1000);
    vi.advanceTimersByTime(10_000);
    await settle();
    expect(closedCount()).toBe("0");

    expect(http).toHaveBeenCalledWith({ headers: { "X-O2-CSRF": "1" } });
  });

  it.each([
    {
      what: "list (404)",
      fail: () => {
        listAnswer = () =>
          Promise.reject(Object.assign(new Error("gone"), { response: { status: 404 } }));
      },
      shows: "Couldn't load support sessions",
    },
    {
      what: "organization picker",
      fail: () => {
        client.get.mockImplementation((url: string) =>
          url.startsWith(ROUTE) ? listAnswer() : Promise.reject(new Error("down")),
        );
      },
      shows: "Couldn't load organizations.",
      retry: "support-sessions-request-org-retry",
      sent: () => client.get.mock.calls.length,
    },
    {
      what: "cut audit stream",
      fail: () => (audit.partial = true),
      shows: "Couldn't load closed",
      retry: "o2-empty-state-action-retry",
      sent: () => audit.reads,
    },
  ])("a failed $what shows its load error, never an empty list", async (row) => {
    row.fail();
    const w = await mountPage();
    expect(w.text()).toContain(row.shows);
    if (!row.retry) return;
    const before = row.sent();
    await w.find(`[data-test="${row.retry}"]`).trigger("click");
    await settle();
    expect(row.sent()).toBeGreaterThan(before);
  });

  it.each([
    {
      code: "SA-01",
      status: 403,
      look: "notice",
      text: "Sign out, then sign in with your work account.",
    },
    {
      code: "SA-06",
      status: 403,
      look: "notice",
      text: "This feature is not available on this deployment.",
    },
    {
      code: "SA-07",
      status: 403,
      look: "notice",
      text: "the Editor or Admin role in `_meta`.",
    },
    {
      code: "SA-10",
      status: 403,
      look: "notice",
      text: "Use your own browser sign-in for this action.",
    },
    { code: "SA-03", status: 409, look: "toast", text: "This request cannot be changed." },
    { code: "SA-08", status: 403, look: "toast", text: "Only an approver can do this." },
    { code: "SA-09", status: 409, look: "toast", text: "This request cannot be started." },
  ])(
    "$code shows as an amber $look or a red toast in the server's words",
    async ({ code, status, look, text }) => {
      const shown = text.replace(/`/g, "");
      if (look === "notice") {
        listAnswer = () => Promise.reject(refusal(status, code, text));
        const w = await mountPage();
        const notice = w.findComponent(OEmptyState);
        expect(notice.props("variant")).toBe("warning");
        expect(notice.text()).toContain("Support sessions aren't available");
        expect(notice.text()).toContain(shown);
        return;
      }
      answerList([request("sr-1", "pending", "lena@example.com")]);
      client.post.mockRejectedValue(refusal(status, code, text));
      const w = await mountPage();
      await w.find('[data-test="support-sessions-approve-sr-1"]').trigger("click");
      // true closes the dialog: a refusal does not succeed on retry.
      expect(await w.findComponent(SupportSessionApproveDialog).props("submit")(2)).toBe(true);
      expect(mockToast).toHaveBeenCalledWith({ variant: "error", message: shown });
    },
  );
});
