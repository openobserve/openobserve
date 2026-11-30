import { ref, shallowRef } from "vue";
import {
  incidentRequestError,
  type IncidentCurrentAttempt,
  type IncidentRecorded,
  type IncidentRecordRequest,
} from "@/services/incidents";
import { mitigationConflict } from "@/utils/incidents/recordRecovery";

export function useRecordMitigation(
  write: (request: IncidentRecordRequest) => Promise<IncidentRecorded>,
  changed: (result: IncidentRecorded) => Promise<void>,
  onConflict: (conflict: Exclude<ReturnType<typeof mitigationConflict>, undefined>) => void,
  failure: () => string,
) {
  const attempt = shallowRef<IncidentCurrentAttempt>();
  const pending = shallowRef<IncidentRecordRequest>();
  const busy = ref(false);
  const error = ref<string>();
  let revision = 0;

  function clear() {
    revision++;
    pending.value = undefined;
    attempt.value = undefined;
    error.value = undefined;
  }

  async function submit(request: IncidentRecordRequest) {
    if (busy.value) return;
    const current = revision;
    busy.value = true;
    error.value = undefined;
    try {
      const result = await write(request);
      if (current !== revision) return;
      clear();
      await changed(result);
    } catch (err) {
      if (current !== revision) return;
      const conflict = mitigationConflict(err);
      if (conflict?.kind === "attempt") {
        pending.value = request;
        attempt.value = conflict.attempt;
        onConflict(conflict);
      } else {
        if (conflict) {
          pending.value = undefined;
          attempt.value = undefined;
          onConflict(conflict);
        }
        error.value = incidentRequestError(err) ?? failure();
      }
    } finally {
      busy.value = false;
    }
  }

  function supersede() {
    if (!pending.value || !attempt.value) return;
    const id = attempt.value.attempt_id ?? undefined;
    return submit({ ...pending.value, expected_attempt_id: id, supersede_attempt_id: id });
  }

  return { attempt, pending, error, busy, clear, submit, supersede };
}
