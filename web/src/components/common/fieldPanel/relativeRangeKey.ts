// Copyright 2026 OpenObserve Inc.

import { parseCalendarToken } from "@/utils/dashboard/calendarPeriods";

/** Identifies a relative range: a rolling one by its period alone, a calendar one ("This week") also by the start it resolved to. */
export const relativeRangeKey = (period: string, startTime: number): string =>
  parseCalendarToken(period) ? `relative:${period}:${startTime}` : `relative:${period}`;
