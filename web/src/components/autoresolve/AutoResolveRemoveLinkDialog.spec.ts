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

import { afterEach, describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import { overlayStubs } from "@/test/unit/helpers/alertAutoResolve";
import AutoResolveRemoveLinkDialog from "./AutoResolveRemoveLinkDialog.vue";

let wrapper: VueWrapper | undefined;

const mountDialog = (props: {
  alertName: string | null;
  others?: string[];
  othersHidden?: number;
}) => {
  wrapper = mount(AutoResolveRemoveLinkDialog, {
    props: { open: true, name: "Restart payments pods", ...props },
    global: { plugins: [i18n], stubs: overlayStubs },
  });
  return wrapper;
};

const STAYS = "It stays saved, and its past runs stay.";
const body = (w: VueWrapper) =>
  w
    .findAll('[data-test="autoresolve-remove-link-body"] p')
    .map((paragraph) => paragraph.text().replace(/\s+/g, " "));

afterEach(() => wrapper?.unmount());

describe("AutoResolveRemoveLinkDialog", () => {
  it("names the AutoResolve in the title and the alert it stops starting from", () => {
    const w = mountDialog({ alertName: "payments-5xx-rate" });

    expect(w.find('[data-test="overlay-title"]').text()).toBe(
      "Remove Restart payments pods from this alert?",
    );
    expect(body(w)).toEqual(["It stops starting from payments-5xx-rate.", STAYS]);
  });

  it.each([
    [["payments-latency-p99"], "payments-latency-p99"],
    [["a", "b"], "a and b"],
    [["a", "b", "c"], "a, b and c"],
  ])("says which alerts still start it: %j", (others, said) => {
    const w = mountDialog({ alertName: "payments-5xx-rate", others });

    expect(body(w)).toEqual([
      `It stops starting from payments-5xx-rate. It still starts from ${said}.`,
      STAYS,
    ]);
  });

  it.each([
    [["a", "b"], 1, "a, b and 1 alert you cannot see"],
    [[], 2, "2 alerts you cannot see"],
  ])("counts the alerts the person cannot see: %j and %i", (others, othersHidden, said) => {
    const w = mountDialog({ alertName: "payments-5xx-rate", others, othersHidden });

    expect(body(w)).toEqual([
      `It stops starting from payments-5xx-rate. It still starts from ${said}.`,
      STAYS,
    ]);
  });

  it("a link whose alert was deleted says so instead of naming it", () => {
    const w = mountDialog({ alertName: null, others: ["payments-latency-p99"] });

    expect(body(w)).toEqual([
      "The alert was deleted. It still starts from payments-latency-p99.",
      STAYS,
    ]);
  });

  it("Remove closes it and confirms; Cancel only closes it", async () => {
    const w = mountDialog({ alertName: "payments-5xx-rate" });

    await w.find('[data-test="overlay-secondary"]').trigger("click");
    expect(w.emitted("update:open")).toEqual([[false]]);
    expect(w.emitted("confirm")).toBeUndefined();

    await w.find('[data-test="overlay-primary"]').trigger("click");
    expect(w.emitted("confirm")).toHaveLength(1);
  });

  it("renders a name as text, never as markup", () => {
    const w = mountDialog({ alertName: "<b>x</b>" });

    expect(w.find('[data-test="autoresolve-remove-link-body"] b').exists()).toBe(false);
    expect(body(w)[0]).toBe("It stops starting from <b>x</b>.");
  });
});
