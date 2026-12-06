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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "vuex";
import i18n from "@/locales";
import SsoCodeCheck from "./SsoCodeCheck.vue";

const verify = vi.fn();
const resend = vi.fn();
vi.mock("@/services/ssoCode", () => ({
  default: { verify: (code: string) => verify(code), resend: () => resend() },
}));

const t = i18n.global.t;
const store = createStore({ state: { zoConfig: { sso_link_lifetime_minutes: 15 } } });

const mountPage = (mode: "code" | "admin" = "code", signUp = false) =>
  mount(SsoCodeCheck, {
    props: { mode, hint: "a•••e@acme.io", signUp },
    global: { plugins: [i18n, store] },
    attachTo: document.body,
  });

const typeCode = async (wrapper: ReturnType<typeof mountPage>, value: string) => {
  await wrapper.find('[data-test="sso-code-input"]').setValue(value);
  await flushPromises();
};

const boxes = (wrapper: ReturnType<typeof mountPage>) =>
  [1, 2, 3, 4, 5, 6].map((i) => wrapper.find(`[data-test="sso-code-box-${i}"]`).text()).join("");

const status = (wrapper: ReturnType<typeof mountPage>) =>
  wrapper.find('[data-test="sso-code-status"]').text();

describe("SsoCodeCheck", () => {
  afterEach(() => {
    vi.useRealTimers();
    verify.mockReset();
    resend.mockReset();
    document.body.innerHTML = "";
  });

  it("opens focused on the first box, says only the masked email, and paste fills and verifies", async () => {
    verify.mockResolvedValue({ data: { status: "wrong" } });
    const wrapper = mountPage();
    await flushPromises();
    const input = wrapper.find('[data-test="sso-code-input"]');
    expect(document.activeElement).toBe(input.element);
    expect(input.attributes()).toMatchObject({
      inputmode: "numeric",
      autocomplete: "one-time-code",
    });
    const text = wrapper.text();
    expect(text).toContain(t("login.ssoCode.title"));
    expect(text).toContain("a•••e@acme.io");
    expect(text).toContain(t("login.ssoCode.footnote"));
    expect(wrapper.find('[data-test="sso-code-verify"]').attributes("disabled")).toBeDefined();

    await typeCode(wrapper, "48");
    expect(boxes(wrapper)).toBe("48");
    expect(verify).not.toHaveBeenCalled();

    await typeCode(wrapper, "482-913");
    expect(boxes(wrapper)).toBe("482913");
    expect(verify).toHaveBeenCalledWith("482913");
    expect(status(wrapper)).toBe(t("login.ssoCode.wrong"));
    const el = input.element as HTMLInputElement;
    expect([el.selectionStart, el.selectionEnd], "the digits are selected to retype").toEqual([
      0, 6,
    ]);

    const verifyButton = wrapper.find('[data-test="sso-code-verify"]');
    expect(verifyButton.attributes("disabled"), "a wrong code is not sent twice").toBeDefined();
    await input.trigger("keydown.enter");
    await typeCode(wrapper, "482913");
    expect(verify).toHaveBeenCalledTimes(1);
    expect(status(wrapper)).toBe(t("login.ssoCode.wrong"));

    await typeCode(wrapper, "4");
    expect(status(wrapper), "typing clears the message").toBe("");
    await typeCode(wrapper, "482914");
    expect(verify).toHaveBeenLastCalledWith("482914");

    verify.mockRejectedValueOnce(new Error("Network Error"));
    await typeCode(wrapper, "550123");
    expect(verify).toHaveBeenCalledTimes(3);
    expect(
      wrapper.find('[data-test="sso-code-verify"]').attributes("disabled"),
      "a code the server never checked can be sent again",
    ).toBeUndefined();
    await input.trigger("keydown.enter");
    await flushPromises();
    expect(verify).toHaveBeenCalledTimes(4);
    expect(verify).toHaveBeenLastCalledWith("550123");
  });

  it.each([
    ["too many tries", "too_many_tries", t("login.ssoCode.expired")],
    ["expired", "expired", t("login.ssoCode.expired")],
  ])("%s clears and locks the boxes until a new code", async (_name, answer, message) => {
    verify.mockResolvedValue({ data: { status: answer } });
    resend.mockResolvedValue({ data: { status: "sent", retry_in: 60 } });
    const wrapper = mountPage();
    await typeCode(wrapper, "000000");
    expect(status(wrapper)).toContain(message);
    expect(boxes(wrapper)).toBe("");
    expect(wrapper.find('[data-test="sso-code-input"]').attributes("disabled")).toBeDefined();

    const again =
      answer === "expired" ? '[data-test="sso-code-send-new"]' : '[data-test="sso-code-resend"]';
    await wrapper.find(again).trigger("click");
    await flushPromises();
    expect(status(wrapper)).toBe(t("login.ssoCode.resent"));
    expect(wrapper.find('[data-test="sso-code-input"]').attributes("disabled")).toBeUndefined();
    expect(wrapper.find('[data-test="sso-code-resend-row"]').text()).toBe(
      t("login.ssoCode.resendIn", { time: "1:00" }),
    );
  });

  it("asks to sign in again once no sign-in is left to send a code for", async () => {
    resend.mockResolvedValue({ data: { status: "restart" } });
    verify.mockResolvedValue({ data: { status: "expired" } });
    const wrapper = mountPage();
    await typeCode(wrapper, "000000");
    await wrapper.find('[data-test="sso-code-send-new"]').trigger("click");
    await flushPromises();
    expect(status(wrapper)).toBe(t("login.ssoCode.restart"));
    expect(wrapper.find('[data-test="sso-code-send-new"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="sso-code-resend"]').exists()).toBe(false);
    await wrapper.find('[data-test="sso-code-back"]').trigger("click");
    expect(wrapper.emitted("back")).toHaveLength(1);
  });

  it("counts down Resend, and at the send limit says when in amber and still verifies", async () => {
    vi.useFakeTimers();
    resend.mockResolvedValue({ data: { status: "limited", retry_in: 761 } });
    const wrapper = mountPage();
    const row = () => wrapper.find('[data-test="sso-code-resend-row"]').text();
    expect(row()).toBe(t("login.ssoCode.resendIn", { time: "1:00" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(row()).toBe(t("login.ssoCode.resend"));

    await wrapper.find('[data-test="sso-code-resend"]').trigger("click");
    await flushPromises();
    expect(status(wrapper)).toBe(t("login.ssoCode.limited", { time: "12:41" }));
    expect(wrapper.find('[data-test="sso-code-status"] span').classes()).toContain(
      "text-status-warning-text",
    );
    expect(row()).toBe(t("login.ssoCode.resendIn", { time: "12:41" }));
    expect(wrapper.find('[data-test="sso-code-input"]').attributes("disabled")).toBeUndefined();
    await typeCode(wrapper, "482913");
    expect(verify, "a code already sent still verifies").toHaveBeenCalledWith("482913");
  });

  it("a resend answered after the code was accepted keeps the success page", async () => {
    vi.useFakeTimers();
    verify.mockResolvedValue({ data: { status: "ok" } });
    let answerResend = (_: unknown) => {};
    resend.mockReturnValue(new Promise((resolve) => (answerResend = resolve)));
    const wrapper = mountPage();
    await vi.advanceTimersByTimeAsync(60_000);
    await wrapper.find('[data-test="sso-code-resend"]').trigger("click");
    await typeCode(wrapper, "482913");
    answerResend({ data: { status: "sent", retry_in: 60 } });
    await flushPromises();
    expect(wrapper.text()).toContain(t("login.ssoCode.successTitle"));
  });

  it("says the code expired once its lifetime passes, without a try", async () => {
    vi.useFakeTimers();
    const wrapper = mountPage();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(status(wrapper)).toContain(t("login.ssoCode.expired"));
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    ["a new way to sign in", false, "login.ssoCode"],
    ["a first sign-up", true, "login.ssoSignUpCode"],
  ] as const)("words %s by its purpose, and continues on success", async (_name, signUp, set) => {
    verify.mockResolvedValue({ data: { status: "ok" } });
    const wrapper = mountPage("code", signUp);
    for (const key of ["title", "footnote"] as const) {
      expect(wrapper.text()).toContain(t(`${set}.${key}`));
    }
    expect(wrapper.text()).toContain(t(`${set}.body`, { email: "a•••e@acme.io" }));
    await typeCode(wrapper, "482913");
    expect(wrapper.text()).toContain(t(`${set}.successTitle`));
    expect(wrapper.text()).toContain(t(`${set}.successBody`));
    await wrapper.find('[data-test="sso-code-continue"]').trigger("click");
    expect(wrapper.emitted("continue")).toHaveLength(1);
  });

  it.each([
    ["asks for the administrator", false, "login.ssoCode.askAdmin"],
    ["tells a first sign-up to retry", true, "login.ssoSignUpCode.paused"],
  ] as const)("%s, with no code boxes, while email is off", async (_name, signUp, set) => {
    const wrapper = mountPage("admin", signUp);
    expect(wrapper.text()).toContain(t(`${set}Title`));
    expect(wrapper.text()).toContain(t(`${set}Body`, { email: "a•••e@acme.io" }));
    expect(wrapper.text().includes(t("login.ssoCode.askAdminTitle"))).toBe(!signUp);
    expect(wrapper.find('[data-test="sso-code-input"]').exists()).toBe(false);
    await wrapper.find('[data-test="sso-ask-admin-back"]').trigger("click");
    expect(wrapper.emitted("back")).toHaveLength(1);
  });

  it("names no sign-in method and leaves no placeholder on any of its pages", async () => {
    verify.mockResolvedValue({ data: { status: "ok" } });
    const [code, signUp] = [mountPage(), mountPage("code", true)];
    const admin = [mountPage("admin").text(), mountPage("admin", true).text()];
    const pages = [code.text(), signUp.text(), ...admin];
    await typeCode(code, "482913");
    pages.push(code.text());
    await typeCode(signUp, "482913");
    pages.push(signUp.text());
    for (const text of pages) expect(text).not.toMatch(/[{}]/);
  });
});
