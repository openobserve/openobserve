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

import { computed, onBeforeUnmount, reactive, ref } from "vue";
import ssoCode, { type CodeStatus, type ResendAnswer } from "@/services/ssoCode";
import { ssoLinkTimerMs } from "@/utils/ssoLink";

export const CODE_LENGTH = 6;
// The countdown after every send; the server's own limits still decide.
export const RESEND_AFTER_SECS = 60;

export type CodePhase =
  | "idle"
  | "verifying"
  | "wrong"
  | "too_many_tries"
  | "expired"
  | "resent"
  | "limited"
  | "restart"
  | "success";

// Phases where the boxes take no input until Resend; at the send limit the sent codes still verify.
const LOCKED: CodePhase[] = ["too_many_tries", "expired", "restart", "success"];

/** One code attempt's state; every answer reads the same whether or not a code went out. */
export function useSsoCode(lifetimeMinutes: number) {
  const digits = ref("");
  const phase = ref<CodePhase>("idle");
  const resendIn = ref(RESEND_AFTER_SECS);
  const location = ref<string | undefined>();
  // The digits the server last called wrong; sending them again would only spend a try.
  const wrongDigits = ref("");
  let ticker: ReturnType<typeof setInterval> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  const locked = computed(() => LOCKED.includes(phase.value));
  const canVerify = computed(
    () =>
      digits.value.length === CODE_LENGTH &&
      !locked.value &&
      phase.value !== "verifying" &&
      !(phase.value === "wrong" && digits.value === wrongDigits.value),
  );
  // Too many tries offers Resend at once; the countdown only paces repeat sends.
  const canResend = computed(
    () =>
      phase.value === "too_many_tries" ||
      (resendIn.value <= 0 && !["verifying", "restart", "success"].includes(phase.value)),
  );

  const tick = () => {
    if (resendIn.value > 0) resendIn.value -= 1;
    if (resendIn.value <= 0 && phase.value === "limited") phase.value = "idle";
  };
  const startExpiry = () => {
    clearTimeout(expiry);
    expiry = setTimeout(() => {
      if (phase.value === "success") return;
      digits.value = "";
      phase.value = "expired";
    }, ssoLinkTimerMs(lifetimeMinutes));
  };
  const stop = () => {
    clearInterval(ticker);
    clearTimeout(expiry);
  };

  const verify = async () => {
    if (!canVerify.value) return;
    phase.value = "verifying";
    const sent = digits.value;
    let status: CodeStatus = "wrong";
    let answered = false;
    try {
      const res = await ssoCode.verify(sent);
      status = res.data.status;
      location.value = res.data.location;
      answered = true;
    } catch {
      status = "wrong";
    }
    if (status === "ok") {
      stop();
      phase.value = "success";
      return;
    }
    if (status !== "wrong") digits.value = "";
    // A failed request never reached the code check, so the same digits may be sent again.
    else if (answered) wrongDigits.value = sent;
    phase.value = status;
  };

  /** Typing clears the last message; the sixth digit verifies at once. */
  const setDigits = (value: string) => {
    if (locked.value || phase.value === "verifying") return;
    digits.value = value.replace(/\D/g, "").slice(0, CODE_LENGTH);
    const again = digits.value.length === CODE_LENGTH && digits.value === wrongDigits.value;
    phase.value = again ? "wrong" : "idle";
    if (digits.value.length === CODE_LENGTH) void verify();
  };

  const resend = async () => {
    if (!canResend.value && phase.value !== "expired") return;
    let answer: ResendAnswer = { status: "sent", retry_in: RESEND_AFTER_SECS };
    try {
      answer = (await ssoCode.resend()).data;
    } catch {
      // A failed resend reads like a sent one; the next try says more.
    }
    // The code typed while this send was in flight may already have been accepted.
    if (phase.value === "success") return;
    digits.value = "";
    resendIn.value = answer.retry_in ?? RESEND_AFTER_SECS;
    if (answer.status === "limited") {
      phase.value = "limited";
      return;
    }
    if (answer.status === "restart") {
      stop();
      phase.value = "restart";
      return;
    }
    wrongDigits.value = "";
    phase.value = "resent";
    startExpiry();
  };

  ticker = setInterval(tick, 1000);
  startExpiry();
  onBeforeUnmount(stop);

  return reactive({
    digits,
    phase,
    resendIn,
    location,
    locked,
    canVerify,
    canResend,
    setDigits,
    verify,
    resend,
  });
}

export type SsoCodeState = ReturnType<typeof useSsoCode>;
