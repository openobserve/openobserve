import { beforeEach, describe, expect, it, vi } from "vitest";

const list = vi.hoisted(() => vi.fn());
vi.mock("@/services/billings", () => ({ default: { list_subscription: list } }));

import { loadBillingFacts, readBillingFacts } from "./billingFacts";

beforeEach(() => {
  list.mockReset();
});

describe("billing facts for the palette", () => {
  it("reads the provider once per org", async () => {
    list.mockResolvedValue({ data: { provider: "stripe" } });
    await loadBillingFacts("acme");
    await loadBillingFacts("acme");
    expect(list).toHaveBeenCalledTimes(1);
    expect(readBillingFacts()).toEqual({ org: "acme", provider: "stripe" });
  });

  it("reads again for another org, and answers no provider when the read is refused", async () => {
    list.mockRejectedValue({ response: { status: 403 } });
    await loadBillingFacts("beta");
    expect(readBillingFacts()).toEqual({ org: "beta", provider: "" });
  });

  it("keeps the answer of the org that is current when an earlier org answers late", async () => {
    let answerFirst!: (value: unknown) => void;
    list.mockImplementationOnce(() => new Promise((resolve) => (answerFirst = resolve)));
    list.mockResolvedValueOnce({ data: { provider: "stripe" } });
    const first = loadBillingFacts("org-a");
    await loadBillingFacts("org-b");
    answerFirst({ data: { provider: "" } });
    await first;
    expect(readBillingFacts()).toEqual({ org: "org-b", provider: "stripe" });
  });

  it("asks again after a failure that is not a refusal", async () => {
    list.mockRejectedValueOnce({ response: { status: 503 } });
    list.mockResolvedValueOnce({ data: { provider: "stripe" } });
    await loadBillingFacts("org-c");
    await loadBillingFacts("org-c");
    expect(readBillingFacts()).toEqual({ org: "org-c", provider: "stripe" });
  });

  it("asks nothing for an empty org", async () => {
    await loadBillingFacts("");
    expect(list).not.toHaveBeenCalled();
  });
});
