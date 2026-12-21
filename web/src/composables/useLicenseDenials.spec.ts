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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addLicenseDeniedError,
  addUsageLimitError,
  clearLicenseDenials,
} from "./useLicenseDenials";
import { toast } from "@/lib/feedback/Toast/useToast";
import { isPageLocked } from "@/composables/useFeatureLock";
import store from "@/stores";
import { usageBlockEnd } from "@/utils/featureGate";

vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/composables/useFeatureLock", () => ({ isPageLocked: vi.fn(() => false) }));

describe("license denials", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // a page change on this test's clock, then a moment after it, so a previous test's clock can't
    // leave the change ahead of this test's requests
    clearLicenseDenials();
    vi.advanceTimersByTime(1);
    vi.mocked(isPageLocked).mockReturnValue(false);
  });
  afterEach(() => {
    // Clear on the fake clock so pageChangedAt does not jump to real time.
    clearLicenseDenials();
    vi.useRealTimers();
    vi.mocked(toast).mockClear();
  });

  it("warns once per feature set, regardless of order, and again for a different set", () => {
    addLicenseDeniedError(["dashboards", "functions"]);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0][0]).toMatchObject({ variant: "warning" });

    addLicenseDeniedError(["functions", "dashboards"]);
    expect(toast).toHaveBeenCalledTimes(1);

    addLicenseDeniedError(["dashboards"]);
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("warns for an empty feature set too", () => {
    addLicenseDeniedError([]);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("warns again after navigation and ignores requests the old page started", () => {
    addLicenseDeniedError(["synthetics"]);
    vi.setSystemTime(Date.now() + 1);
    clearLicenseDenials();
    addLicenseDeniedError(["oncall"], Date.now() - 1);
    expect(toast).toHaveBeenCalledTimes(1);
    addLicenseDeniedError(["synthetics"]);
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("words a contract denial apart from a license one for the same features", () => {
    addLicenseDeniedError(["oncall"]);
    addLicenseDeniedError(["oncall"], Date.now(), true);
    expect(toast).toHaveBeenCalledTimes(2);
    expect(vi.mocked(toast).mock.calls[0][0].title).not.toEqual(
      vi.mocked(toast).mock.calls[1][0].title,
    );
  });

  it("stays silent on a locked page", () => {
    vi.mocked(isPageLocked).mockReturnValue(true);
    addLicenseDeniedError(["synthetics"]);
    expect(toast).not.toHaveBeenCalled();
  });

  describe("usage-limit refusals", () => {
    const zoConfig = store.state.zoConfig;
    const message = (call = 0) => String(vi.mocked(toast).mock.calls[call][0].message);
    afterEach(() => {
      store.state.zoConfig = zoConfig;
    });

    it("shows once per page", () => {
      addUsageLimitError(["ingestion"]);
      addUsageLimitError(["ingestion"]);
      expect(toast).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast).mock.calls[0][0]).toMatchObject({ variant: "warning" });

      vi.advanceTimersByTime(1);
      clearLicenseDenials();
      addUsageLimitError([]);
      expect(toast).toHaveBeenCalledTimes(2);
    });

    it("is worded like the banner: the org's block, plain meter names and the banner's end time (B50)", () => {
      const until = Date.UTC(2026, 11, 14, 0, 0) * 1000;
      store.state.zoConfig = {
        ...zoConfig,
        contract_usage_block: { meters: ["ingestion"], until },
      };
      addUsageLimitError(["query"]);
      const text = message();
      expect(text).toContain(usageBlockEnd(until));
      expect(text).not.toContain("(ingestion)");
      expect(text).not.toContain("query");
      expect(text).not.toContain("account manager");
      expect(text).not.toContain("2026-12-14 00:00 UTC");
    });

    it("names the refusal's meters until the org config has the block", () => {
      store.state.zoConfig = { ...zoConfig, contract_usage_block: null };
      addUsageLimitError(["data_retention"]);
      expect(message()).not.toContain("data_retention");
    });

    it("ignores a refusal of a request the previous page started", () => {
      const started = Date.now();
      vi.advanceTimersByTime(10);
      clearLicenseDenials();
      addUsageLimitError(["ingestion"], started);
      expect(toast).not.toHaveBeenCalled();
    });
  });
});
