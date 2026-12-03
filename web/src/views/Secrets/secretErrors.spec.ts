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
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import { raw, type TranslateFn } from "@/types/i18n";
import SecretErrorCard from "./SecretErrorCard.vue";
import SecretSaveRefusal from "./SecretSaveRefusal.vue";
import {
  createErrorText,
  parseSecretError,
  secretErrorText,
  secretErrorUsage,
} from "./secretErrors";

const t = i18n.global.t as unknown as TranslateFn;

describe("secret errors", () => {
  it("parses the consumer error string", () => {
    expect(parseSecretError("secret_error:secret_deleted:PAGERDUTY_ROUTING_KEY")).toEqual({
      code: "secret_deleted",
      name: "PAGERDUTY_ROUTING_KEY",
    });
    expect(parseSecretError("http_4xx")).toBeNull();
  });

  it.each([
    ["secret_not_deleted", null],
    ["variable_feeds_secret_consumer", null],
    ["refs_too_large", null],
    ["secret_value_too_large", "The value is too large. The limit is 64 KiB."],
    [
      "secret_kind_mismatch",
      "A variable reference names a secret. Reference it as a secret instead.",
    ],
    ["secret_unbound", /save it again/],
    ["delivery_stale", /line break/],
    ["ref_not_allowed_in_field", "Secret and variable references can't be used in this field."],
    ["store_variable_unsupported", /can't be used in synthetics checks yet/],
    [
      "store_disabled",
      "The secret store is not available on this cluster. Ask an org admin for help.",
    ],
    ["allowed_consumers_empty", "Choose at least one consumer type that may use this secret."],
    ["pin_override_reason_required", "Allowing any host needs a reason."],
  ])("has our own copy for %s", (code, expected) => {
    const text = secretErrorText(t, { response: { data: { code, message: code } } }, raw("fb"));
    if (expected === null) expect(text).not.toBe(code);
    else if (expected instanceof RegExp) expect(text).toMatch(expected);
    else expect(text).toBe(expected);
  });

  it("names the secret a vars reference points at and the reference to write", () => {
    const w = mount(SecretSaveRefusal, {
      props: { refusal: { code: "secret_kind_mismatch", secret: "TOKEN" } },
      global: { plugins: [i18n] },
    });
    expect(w.text()).toContain(
      "Not saved: TOKEN is a secret, not a variable. Write {{secrets.TOKEN}} instead.",
    );
  });

  it("names the store variable a synthetics check refused", () => {
    const w = mount(SecretSaveRefusal, {
      props: { refusal: { code: "store_variable_unsupported", secret: "REGION" } },
      global: { plugins: [i18n] },
    });
    expect(w.text()).toContain(
      "Not saved: {{vars.REGION}} is a store variable. Store variables can't be used in synthetics checks yet.",
    );
    expect(w.find("[data-test='secret-save-refusal-code']").text()).toBe(
      "store_variable_unsupported",
    );
  });

  it("says a refused create needs a create grant, whatever the 403 body", () => {
    const plain = { response: { status: 403, data: "Unauthorized Access" } };
    const store = {
      response: { status: 403, data: { code: "secret_access_required", message: "x" } },
    };
    for (const e of [plain, store]) {
      expect(createErrorText(t, e, "fb" as any)).toBe(
        "You can't create secrets or variables here. Ask an org admin for a create grant.",
      );
    }
    const taken = { response: { status: 409, data: { code: "secret_name_taken" } } };
    expect(createErrorText(t, taken, "fb" as any)).toBe(secretErrorText(t, taken, "fb" as any));
  });

  it("reads the usage list a 409 carries", () => {
    const usage = [{ path: [], field: "f", status: "bound", token_name: "" }];
    expect(secretErrorUsage({ response: { data: { code: "secret_in_use", usage } } })).toEqual(
      usage,
    );
    expect(secretErrorUsage({ response: { data: { code: "x" } } })).toEqual([]);
  });

  it("falls back to the server message, then the caller's text, for an unknown code", () => {
    const unknown = { response: { data: { code: "brand_new", message: "server says" } } };
    expect(secretErrorText(t, unknown, "fb" as any)).toBe("server says");
    expect(secretErrorText(t, {}, "fb" as any)).toBe("fb");
  });

  it("names the secret when a send was refused", () => {
    const w = mount(SecretErrorCard, {
      props: { error: "secret_error:secret_deleted:PAGERDUTY_ROUTING_KEY" },
      global: { plugins: [i18n] },
    });
    expect(w.text()).toContain("Not sent: secret PAGERDUTY_ROUTING_KEY: It was deleted.");
  });
});
