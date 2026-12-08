// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import settings from "./settings";
import { settingCategoryQuery, settingQuery } from "./settings.queries";

vi.mock("./settings", () => ({ default: { getSetting: vi.fn(), listSettings: vi.fn() } }));

const getSetting = settings.getSetting as unknown as ReturnType<typeof vi.fn>;
const listSettings = settings.listSettings as unknown as ReturnType<typeof vi.fn>;

afterEach(() => {
  queryClient.clear();
  getSetting.mockReset();
  listSettings.mockReset();
});

describe("settingQuery", () => {
  it.each([403, 404])("caches a %s as null so the next read does not ask again", async (status) => {
    getSetting.mockRejectedValue({ response: { status } });
    expect(await queryClient.fetchQuery(settingQuery("acme", "home"))).toBeNull();
    expect(await queryClient.fetchQuery(settingQuery("acme", "home"))).toBeNull();
    expect(getSetting).toHaveBeenCalledTimes(1);
  });

  it("still fails on a server error", async () => {
    getSetting.mockRejectedValue({ response: { status: 400 } });
    await expect(queryClient.fetchQuery(settingQuery("acme", "home"))).rejects.toBeTruthy();
  });
});

describe("settingCategoryQuery", () => {
  it("reads every org setting of the category in one request", async () => {
    const stored = { home: { setting_value: 1 }, theme: { setting_value: "dark" } };
    listSettings.mockResolvedValue({ data: stored });
    expect(await queryClient.fetchQuery(settingCategoryQuery("acme", "ui"))).toEqual(stored);
    expect(listSettings).toHaveBeenCalledWith("acme", undefined, "ui");
  });

  it("caches a 403 as no settings so the next read does not ask again", async () => {
    listSettings.mockRejectedValue({ response: { status: 403 } });
    expect(await queryClient.fetchQuery(settingCategoryQuery("acme", "ui"))).toEqual({});
    expect(await queryClient.fetchQuery(settingCategoryQuery("acme", "ui"))).toEqual({});
    expect(listSettings).toHaveBeenCalledTimes(1);
  });

  it("still fails on a server error", async () => {
    listSettings.mockRejectedValue({ response: { status: 400 } });
    await expect(queryClient.fetchQuery(settingCategoryQuery("acme", "ui"))).rejects.toBeTruthy();
  });
});
