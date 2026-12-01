import { onScopeDispose, ref } from "vue";

const CONFIRM_MS = 5_000;

export function usePageTeamConfirm() {
  const confirming = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    clearTimeout(timer);
    confirming.value = false;
  }

  function press() {
    if (confirming.value) {
      cancel();
      return true;
    }
    confirming.value = true;
    timer = setTimeout(cancel, CONFIRM_MS);
    return false;
  }

  onScopeDispose(cancel);
  return { confirming, cancel, press };
}
