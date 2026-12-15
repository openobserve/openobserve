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

import {
  computed,
  nextTick,
  onScopeDispose,
  readonly,
  ref,
  watch,
  type ComputedRef,
  type Ref,
} from "vue";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import { useStore } from "vuex";
import { useOrgId } from "@/composables/query/useOrgId";
import { gt, type I18nKey } from "@/types/i18n";
import { copyPendingText, copyToClipboard } from "@/utils/clipboard";
import { configFullQuery } from "@/services/config.queries";
import workflowService, {
  dryRunHook,
  type DryRunResult,
  type HttpAuthMode,
  type HttpCredential,
  type HttpTriggerConfig,
  type HttpTriggerPermissions,
  type HttpTriggerState,
  type OverlapSeconds,
  type PutHttpTriggerPayload,
} from "@/services/workflows";
import {
  deleteHttpTriggerMutation,
  httpTriggerSecretMutationKey,
  putHttpTriggerMutation,
  revealHttpCredentialSecretMutation,
  revokeHttpCredentialMutation,
  rotateHttpCredentialMutation,
  workflowHttpTriggerQuery,
} from "@/services/workflows.queries";
import { DEFAULT_SAMPLE_BODY, buildSnippet } from "./httpSnippets";
import { buildHttpRequestSample } from "./httpRequestSample";
import { HttpEndpointError } from "./httpEndpointUi";

export type EndpointPhase = "loading" | "error" | "off" | "unsaved" | "revealing" | "steady";

/** Where the endpoint stands for the panel and the header chip. */
export type EndpointStatus = "unsaved" | "not_configured" | "off" | "draft" | "paused" | "on";

export type RevealKind = "created" | "rotated" | "switched";
/** What a rotate did to the credential that was active: kept until expiry, revoked, or none existed. */
export type RotateReplaced = "retiring" | "revoked" | "none";

/** Where the panel is open: the editor runs tests on its canvas, the list cannot. */
export type EndpointContext = "editor" | "list";

/** What the panel does on Run test: the editor closes it and opens Test with `seed`; `runAt` (µs) marks a seed taken from the latest HTTP run. */
export type RunTestAction =
  { kind: "open_test"; seed: unknown[]; runAt?: number } | { kind: "open_workflow"; hint: I18nKey };

export interface UseWorkflowHttpEndpointArgs {
  workflowId: Ref<string | null>;
  isDraftOnly: Ref<boolean>;
  /** A paused workflow refuses calls; omit when the caller does not know. */
  workflowEnabled?: Ref<boolean>;
  context?: EndpointContext;
  /** Unsaved workflow (no id): called before PUT; the editor passes `persistDraft`. */
  beforeCreate?: () => Promise<boolean>;
}

interface RunDetailBody {
  data?: { output_map?: Record<string, unknown>; input_map?: Record<string, unknown> };
}

const NO_PERMISSIONS: HttpTriggerPermissions = { edit: false, test: false, reveal: false };

const errorMessage = (err: unknown): string =>
  (err as { response?: { data?: { message?: string } } } | null)?.response?.data?.message ??
  gt("common.unknownError");

const errorStatus = (err: unknown): number | undefined =>
  (err as { response?: { status?: number } } | null)?.response?.status;

const without = (record: Record<string, string>, key: string): Record<string, string> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

/** A revoked row is never live; a retiring one only until `expires_at` (µs). */
export const isLiveCredential = (c: HttpCredential, nowUs = Date.now() * 1000): boolean =>
  c.state === "active" || (c.state === "retiring" && (c.expires_at ?? 0) > nowUs);

/** Drives the endpoint panel; every secret it reveals lives only in its own refs, never in a cache. */
export function useWorkflowHttpEndpoint(args: UseWorkflowHttpEndpointArgs) {
  const { workflowId, isDraftOnly, workflowEnabled, beforeCreate, context = "editor" } = args;
  const store = useStore();
  const queryClient = useQueryClient();
  const orgId = useOrgId();
  const id = computed(() => workflowId.value ?? "");

  const trigger = useQuery(() => workflowHttpTriggerQuery(orgId.value, id.value));
  const put = useMutation(() => putHttpTriggerMutation(orgId.value, id.value));
  const remove = useMutation(() => deleteHttpTriggerMutation(orgId.value, id.value));
  const rotation = useMutation(() => rotateHttpCredentialMutation(orgId.value, id.value));
  const revocation = useMutation(() => revokeHttpCredentialMutation(orgId.value, id.value));
  const reveal = useMutation(() => revealHttpCredentialSecretMutation(orgId.value, id.value));

  const revealedSecret = ref<string | null>(null);
  const revealedMode = ref<HttpAuthMode | null>(null);
  const revealKind = ref<RevealKind | null>(null);
  const rotateReplaced = ref<RotateReplaced | null>(null);
  const endpointExists = ref(false);
  const revealedCredentials = ref<Record<string, string>>({});
  const revealing = ref<string | null>(null);
  const revealError = ref<Record<string, string>>({});
  const revoking = ref<string | null>(null);

  const state: ComputedRef<HttpTriggerState | undefined> = computed(() => trigger.data.value);
  const config = computed<HttpTriggerConfig | undefined>(() =>
    state.value?.configured ? state.value : undefined,
  );
  const permissions = computed(() => state.value?.permissions ?? NO_PERMISSIONS);
  const credentials = computed(() => config.value?.credentials ?? []);
  const liveCredentials = computed(() => credentials.value.filter((c) => isLiveCredential(c)));
  const activeCredential = computed(() => liveCredentials.value.find((c) => c.state === "active"));
  const retiringCredential = computed(() =>
    liveCredentials.value.find((c) => c.state === "retiring"),
  );

  // An unsaved workflow has no id to ask the server with, so the selected org's admin flag decides (request/organization/mod.rs).
  const orgAdmin = useQuery(() => ({
    ...configFullQuery(orgId.value),
    enabled: !workflowId.value && !!orgId.value,
    select: (data: { is_org_admin?: boolean } | undefined) => data?.is_org_admin === true,
  }));
  const mayCreateCredentials = computed(
    () => store.state.zoConfig?.rbac_enabled === true || orgAdmin.data.value === true,
  );

  const status = computed<EndpointStatus | undefined>(() => {
    if (!workflowId.value) return "unsaved";
    if (!state.value) return undefined;
    if (!config.value) return "not_configured";
    if (!config.value.enabled) return "off";
    if (isDraftOnly.value) return "draft";
    if (workflowEnabled?.value === false) return "paused";
    return "on";
  });

  const phase = computed<EndpointPhase>(() => {
    if (!workflowId.value) return "unsaved";
    if (revealedSecret.value !== null) return "revealing";
    if (!state.value) return trigger.isError.value ? "error" : "loading";
    return config.value?.enabled ? "steady" : "off";
  });

  const chip = computed<"success" | "warning" | null>(() => {
    if (status.value === "on") return "success";
    if (status.value === "draft" || status.value === "paused") return "warning";
    return null;
  });

  const canTurnOn = computed(() => {
    if (!workflowId.value) return mayCreateCredentials.value;
    if (config.value) return permissions.value.edit;
    return permissions.value.edit && permissions.value.reveal;
  });

  const canRunTest = computed(
    () => !!config.value && permissions.value.edit && permissions.value.test,
  );

  const runTestHint = computed<I18nKey>(() =>
    context === "list" ? "workflow.http.runTestHintList" : "workflow.http.runTestHint",
  );

  const rotateBlocked = computed(() => !!retiringCredential.value && !!activeCredential.value);
  // No live credential is still a valid rotate: the server mints a new one.
  const canRotate = computed(
    () => permissions.value.edit && permissions.value.reveal && !rotateBlocked.value,
  );

  // reset() alone leaves the settled mutation, data included, in the MutationCache until its gcTime.
  const dropSecretMutations = () => {
    const cache = queryClient.getMutationCache();
    for (const m of cache.findAll({
      mutationKey: httpTriggerSecretMutationKey(orgId.value, id.value),
    })) {
      if (m.state.status !== "pending") cache.remove(m);
    }
  };

  const takeSecret = (
    secret: string | null,
    mode: HttpAuthMode,
    kind: RevealKind,
    reset: () => void,
  ) => {
    reset();
    dropSecretMutations();
    if (secret === null) return;
    revealedSecret.value = secret;
    revealedMode.value = mode;
    revealKind.value = kind;
    rotateReplaced.value = null;
  };

  const forgetRows = () => {
    revealedCredentials.value = {};
    revealError.value = {};
  };

  const endReveal = () => {
    revealedSecret.value = null;
    revealedMode.value = null;
    revealKind.value = null;
    rotateReplaced.value = null;
    endpointExists.value = false;
    forgetRows();
  };

  const fetchSecret = async (credentialId: string): Promise<string> => {
    try {
      return (await reveal.mutateAsync({ credential_id: credentialId })).secret;
    } finally {
      reveal.reset();
      dropSecretMutations();
    }
  };

  /** Refetches the endpoint; false when the read failed (the last good data stays on screen). */
  const refresh = async (): Promise<boolean> => {
    const result = await trigger.refetch();
    return !result.isError;
  };

  const revealCredential = async (credentialId: string) => {
    if (!permissions.value.reveal) return;
    revealing.value = credentialId;
    revealError.value = without(revealError.value, credentialId);
    try {
      const value = await fetchSecret(credentialId);
      revealedCredentials.value = { ...revealedCredentials.value, [credentialId]: value };
    } catch (err) {
      revealError.value = { ...revealError.value, [credentialId]: errorMessage(err) };
      if (errorStatus(err) === 404) void refresh();
    } finally {
      revealing.value = null;
    }
  };

  const hideCredential = (credentialId: string) => {
    revealedCredentials.value = without(revealedCredentials.value, credentialId);
  };

  /** Copies the shown value, else starts the fetch inside the click and keeps nothing; the caller toasts. */
  const copyCredential = (credentialId: string): Promise<boolean> => {
    const shown = revealedCredentials.value[credentialId];
    if (shown !== undefined) return copyToClipboard(shown, gt, { silent: true });
    return copyPendingText(fetchSecret(credentialId));
  };

  const copyExample = (): Promise<boolean> => {
    const current = config.value;
    if (!current) return Promise.resolve(false);
    const build = (secret: string | null) =>
      buildSnippet("curl", {
        url: current.url,
        mode: current.auth_mode,
        secret,
        sampleBody: DEFAULT_SAMPLE_BODY,
      });
    const active = activeCredential.value;
    if (!permissions.value.reveal || !active) {
      return copyToClipboard(build(null), gt, { silent: true });
    }
    const shown = revealedCredentials.value[active.id];
    if (shown !== undefined) return copyToClipboard(build(shown), gt, { silent: true });
    const mode = current.auth_mode;
    return copyPendingText(
      fetchSecret(active.id).then((secret) => {
        if (config.value?.auth_mode !== mode || activeCredential.value?.id !== active.id) {
          throw new HttpEndpointError("workflow.http.copyCredentialChanged");
        }
        return build(secret);
      }),
    );
  };

  const putAndReveal = async (payload: PutHttpTriggerPayload, kind: RevealKind) => {
    const result = await put.mutateAsync(payload);
    takeSecret(result.secret, payload.auth_mode, kind, put.reset);
    return result;
  };

  const turnOn = async (mode: HttpAuthMode = "token") => {
    if (!workflowId.value) {
      if (!beforeCreate || !(await beforeCreate())) return;
      // Lets the mutation options pick up the id the editor assigned while saving the draft.
      await nextTick();
      if (!workflowId.value) return;
      // The PUT's invalidation reuses a first read still in flight, so its pre-create answer would stick.
      await queryClient.cancelQueries({
        queryKey: workflowHttpTriggerQuery(orgId.value, id.value).queryKey,
      });
    }
    const existing = config.value;
    try {
      const result = await putAndReveal(
        { enabled: true, auth_mode: existing?.auth_mode ?? mode },
        "created",
      );
      endpointExists.value = !existing && result.secret === null;
    } catch (err) {
      if (!existing && errorStatus(err) === 403) {
        throw new HttpEndpointError("workflow.http.createForbidden");
      }
      throw err;
    }
  };

  const turnOff = async () => {
    const current = config.value;
    if (!current) return;
    await putAndReveal({ enabled: false, auth_mode: current.auth_mode }, "created");
  };

  const switchMode = async (mode: HttpAuthMode) => {
    const current = config.value;
    if (!current || current.auth_mode === mode) return;
    forgetRows();
    await putAndReveal({ enabled: current.enabled, auth_mode: mode }, "switched");
  };

  const saveLimits = async (limits: { max_body_bytes: number; rate_limit_per_minute: number }) => {
    const current = config.value;
    if (!current) return;
    await putAndReveal(
      { enabled: current.enabled, auth_mode: current.auth_mode, ...limits },
      "created",
    );
  };

  const rotate = async (overlapSeconds: OverlapSeconds) => {
    const current = config.value;
    if (!current) throw new HttpEndpointError("workflow.http.errorNotConfigured");
    if (rotateBlocked.value) {
      throw new HttpEndpointError(
        current.auth_mode === "signature"
          ? "workflow.http.rotateBlockedSigned"
          : "workflow.http.rotateBlocked",
      );
    }
    if (!canRotate.value) throw new HttpEndpointError("workflow.http.errorNotAllowed");
    let replaced: RotateReplaced = "none";
    if (activeCredential.value) replaced = overlapSeconds > 0 ? "retiring" : "revoked";
    const result = await rotation.mutateAsync({ overlap_seconds: overlapSeconds });
    takeSecret(result.secret, current.auth_mode, "rotated", rotation.reset);
    rotateReplaced.value = replaced;
  };

  const revoke = async (credentialId: string) => {
    revoking.value = credentialId;
    try {
      await revocation.mutateAsync({ credential_id: credentialId });
      hideCredential(credentialId);
    } finally {
      revoking.value = null;
    }
  };

  const deleteEndpoint = async () => {
    await remove.mutateAsync();
    endReveal();
  };

  /** Dry run from the browser with the token on screen, else the active one fetched for this call only. */
  const sendTest = async (body: string = DEFAULT_SAMPLE_BODY): Promise<DryRunResult> => {
    const current = config.value;
    if (!current) throw new HttpEndpointError("workflow.http.errorNotConfigured");
    const mode =
      revealedSecret.value === null ? current.auth_mode : (revealedMode.value ?? current.auth_mode);
    // The signing secret never goes into browser code, so signed endpoints test with the example script.
    if (mode !== "token") throw new HttpEndpointError("workflow.http.sendTestSigned");
    let token = revealedSecret.value;
    if (token === null) {
      const active = activeCredential.value;
      if (!active) throw new HttpEndpointError("workflow.http.errorNoLiveCredential");
      token = revealedCredentials.value[active.id] ?? (await fetchSecret(active.id));
    }
    return dryRunHook({ url: current.url, token, body, contentType: "application/json" });
  };

  /** The trigger step's records of a stored run; null when the run holds none or cannot be read. */
  const runTriggerInput = async (runId: string, nodeId: string): Promise<unknown[] | null> => {
    try {
      const res = await workflowService.getWorkflowRun({
        org_identifier: orgId.value,
        id: id.value,
        run_id: runId,
      });
      const body: RunDetailBody | undefined = res.data;
      const records = body?.data?.output_map?.[nodeId] ?? body?.data?.input_map?.[nodeId];
      return Array.isArray(records) && records.length > 0 ? records : null;
    } catch {
      return null;
    }
  };

  /** The Test dialog always runs the in-memory graph, so the seed is the latest HTTP run's input or the sample. */
  const runTest = async (triggerNodeId?: string): Promise<RunTestAction> => {
    if (context === "list") return { kind: "open_workflow", hint: runTestHint.value };
    const call = config.value?.last_call;
    const input = call && triggerNodeId ? await runTriggerInput(call.run_id, triggerNodeId) : null;
    if (call && input) return { kind: "open_test", seed: input, runAt: call.received_at };
    return { kind: "open_test", seed: buildHttpRequestSample({ trigger_id: "test" }) };
  };

  watch(orgId, endReveal);
  watch(workflowId, endReveal);
  // Keyed on the fetch settling, not dataUpdatedAt, which a refetch in the same millisecond leaves unchanged.
  watch(trigger.isFetching, (fetching, wasFetching) => {
    if (wasFetching && !fetching) revealedCredentials.value = {};
  });
  onScopeDispose(endReveal);

  return {
    state,
    config,
    phase,
    status,
    chip,
    permissions,
    credentials,
    liveCredentials,
    activeCredential,
    retiringCredential,
    storageWarning: computed(() => state.value?.secrets_encrypted_at_rest === false),
    canTurnOn,
    canRotate,
    canRunTest,
    runTestHint,
    rotateBlocked,
    endpointExists: readonly(endpointExists),
    revealedSecret: readonly(revealedSecret),
    revealKind: readonly(revealKind),
    rotateReplaced: readonly(rotateReplaced),
    revealActive: computed(() => revealedSecret.value !== null),
    revealedCredentials: readonly(revealedCredentials),
    revealing: readonly(revealing),
    revealError: readonly(revealError),
    revoking: readonly(revoking),
    saving: put.isPending,
    rotating: rotation.isPending,
    deleting: remove.isPending,
    loading: trigger.isPending,
    fetching: trigger.isFetching,
    revealCredential,
    hideCredential,
    copyCredential,
    copyExample,
    turnOn,
    turnOff,
    switchMode,
    rotate,
    revoke,
    saveLimits,
    deleteEndpoint,
    sendTest,
    runTest,
    endReveal,
    refresh,
  };
}
