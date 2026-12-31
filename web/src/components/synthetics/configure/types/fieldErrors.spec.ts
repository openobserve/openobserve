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
import { mount, type VueWrapper } from "@vue/test-utils";
import { defaultProtocolConfig } from "@/utils/synthetics/buildPayload";
import store from "@/test/unit/helpers/store";
import type { ProtocolCheck, ProtocolCheckType } from "@/types/synthetics";
import CheckAuthNetwork from "../CheckAuthNetwork.vue";
import CheckHttpConfig from "./CheckHttpConfig.vue";
import CheckTcpConfig from "./CheckTcpConfig.vue";
import CheckTlsConfig from "./CheckTlsConfig.vue";
import CheckSshConfig from "./CheckSshConfig.vue";

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: (key: string) => key })),
}));

let wrapper: VueWrapper | undefined;
afterEach(() => wrapper?.unmount());

// The real OInput, because it only shows a message while `error` is also set.
describe("validation errors on the per-type fields", () => {
  it.each([
    ["http", "http.timeout_ms", "synthetics-check-http-timeout-input", CheckHttpConfig],
    ["tcp", "tcp.timeout_ms", "synthetics-check-tcp-timeout-input", CheckTcpConfig],
    ["tls", "tls.timeout_ms", "synthetics-check-tls-timeout-input", CheckTlsConfig],
    ["ssh", "ssh.timeout_ms", "synthetics-check-ssh-timeout-input", CheckSshConfig],
    ["tcp", "tcp.port", "synthetics-check-tcp-port-input", CheckTcpConfig],
    ["tls", "tls.port", "synthetics-check-tls-port-input", CheckTlsConfig],
    ["ssh", "ssh.port", "synthetics-check-ssh-port-input", CheckSshConfig],
    ["ssh", "ssh.username", "synthetics-check-ssh-username-input", CheckSshConfig],
    ["http", "auth.username", "synthetics-check-auth-network-username-input", CheckAuthNetwork],
  ] as [ProtocolCheckType, string, string, any][])(
    "%s shows the %s error on its field only",
    (type, path, field, component) => {
      const check = {
        checkType: type,
        name: "",
        url: "",
        auth: { type: "basic", username: "", password: "" },
        ...defaultProtocolConfig(type),
      } as unknown as ProtocolCheck;
      wrapper = mount(component, {
        props: { check, validationErrors: { [path]: "Fix me" } },
        global: { plugins: [store], stubs: { FilterBuilder: true } },
      });
      expect(wrapper.find(`[data-test="${field}-error"]`).text()).toBe("Fix me");
      expect(wrapper.findAll("[data-test-error-text]")).toHaveLength(1);
    },
  );
});
