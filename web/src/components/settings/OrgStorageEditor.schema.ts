// Copyright 2026 OpenObserve Inc.
//
// Provider-discriminated validation schema for OrgStorageEditor.vue. The storage
// provider is chosen from a custom card grid (not an <input>), so it is bridged
// into the form as `selectedProvider` and `superRefine` branches on it.
//
// Per-provider required credentials (all trimmed):
//   • AwsCredentials    → bucket_name, access_key, secret_key
//   • AzureCredentials  → storage_account, bucket_name, secret_key
//   • GcpServiceAccount → bucket_name, project_name, service_account_name
//   • AwsRoleArn        → bucket_name, region, role_arn, external_id

import { z } from "zod";
import { hasRef, REFUSED_FIELD_KEY } from "@/components/secrets/secretRefs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const makeOrgStorageEditorSchema = (t: (_key: string) => string) =>
  z
    .object({
      // Bridged discriminator (the provider card grid).
      selectedProvider: z.string().optional().default(""),
      // All credential fields are loose at the object level; the per-provider
      // requireds are enforced in superRefine below.
      server_url: z.string().optional().default(""),
      region: z.string().optional().default(""),
      bucket_name: z.string().optional().default(""),
      access_key: z.string().optional().default(""),
      storage_account: z.string().optional().default(""),
      secret_key: z.string().optional().default(""),
      role_arn: z.string().optional().default(""),
      external_id: z.string().optional().default(""),
      project_name: z.string().optional().default(""),
      service_account_name: z.string().optional().default(""),
    })
    .superRefine((val, ctx) => {
      const require = (field: keyof typeof val, msgKey: string) => {
        if (!String(val[field] ?? "").trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: t(msgKey),
          });
        }
      };

      // The custom endpoint is the host credentials are sent to, so it stays literal.
      if (hasRef(val.server_url)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["server_url"],
          message: t(REFUSED_FIELD_KEY),
        });
      }

      switch (val.selectedProvider) {
        case "AwsCredentials":
          require("bucket_name", "storage_settings.bucketNameRequired");
          require("access_key", "storage_settings.accessKeyRequired");
          require("secret_key", "storage_settings.secretKeyRequired");
          break;
        case "AzureCredentials":
          require("storage_account", "storage_settings.storageAccountRequired");
          require("bucket_name", "storage_settings.bucketNameRequired");
          require("secret_key", "storage_settings.secretKeyRequired");
          break;
        case "GcpServiceAccount":
          require("bucket_name", "storage_settings.bucketNameRequired");
          require("project_name", "storage_settings.projectIdRequired");
          require("service_account_name", "storage_settings.serviceAccountEmailRequired");
          {
            const sa = val.service_account_name.trim();
            if (hasRef(sa)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["service_account_name"],
                message: t(REFUSED_FIELD_KEY),
              });
            } else if (sa && !EMAIL_RE.test(sa)) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["service_account_name"],
                message: t("storage_settings.serviceAccountEmailInvalid"),
              });
            }
          }
          break;
        case "AwsRoleArn":
          require("bucket_name", "storage_settings.bucketNameRequired");
          require("region", "storage_settings.regionRequired");
          require("role_arn", "storage_settings.roleARNRequired");
          require("external_id", "storage_settings.externalIdRequired");
          break;
      }
    });

export type OrgStorageEditorForm = z.infer<ReturnType<typeof makeOrgStorageEditorSchema>>;
