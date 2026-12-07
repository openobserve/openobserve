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

import { describe, expect, it } from "vitest";
import { buildPrefillFromAssistant, type AlertProposal } from "./fromAssistant";

const proposal = {
  name: "nginx_realtime",
  stream_type: "logs",
  stream_name: "nginx",
  is_real_time: true,
  pending_period_sec: 300,
  query_condition: { type: "custom", conditions: { conditions: [] } },
  trigger_condition: {},
} as unknown as AlertProposal;

describe("buildPrefillFromAssistant", () => {
  it("carries the proposal's realtime mode and hold to the form seed", () => {
    const prefill = buildPrefillFromAssistant(proposal, "nginx");
    expect([prefill.meta?.isRealTime, prefill.meta?.pendingPeriodSec]).toEqual([true, 300]);
  });
});
