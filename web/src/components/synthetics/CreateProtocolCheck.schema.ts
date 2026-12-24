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

import { z } from "zod";
import {
  checkSchedule,
  httpUrlOrTemplate,
  type Translate,
} from "@/components/synthetics/CreateBrowserTest.schema";
import type { ProtocolCheckType } from "@/types/synthetics";

// The server's own limits; its maximum timeout is configurable, so only it checks that.
const MAX_NAME_BYTES = 256;
const MIN_TIMEOUT_MS = 1000;
const MAX_PORT = 65535;

const requiredText = (message: string) => z.string().refine((v) => v.trim() !== "", { message });

const checkName = (t: Translate) =>
  requiredText(t("synthetics.validation.nameRequired")).refine(
    (v) => new TextEncoder().encode(v).length <= MAX_NAME_BYTES,
    { message: t("synthetics.validation.nameTooLong") },
  );

/** The server's `validate_host_target`: a host or host:port, never a URL. */
const hostTarget = (t: Translate) =>
  requiredText(t("synthetics.validation.hostRequired")).refine(
    (v) => !v.includes("://") && !/\p{White_Space}/u.test(v),
    { message: t("synthetics.validation.hostInvalid") },
  );

const timeoutMs = (t: Translate) =>
  z.number().refine((v) => Number.isInteger(v) && v >= MIN_TIMEOUT_MS, {
    message: t("synthetics.validation.wholeNumberMin", { min: MIN_TIMEOUT_MS }),
  });

const portNumber = (t: Translate) =>
  z
    .number()
    .nullable()
    .refine((v) => v !== null && Number.isInteger(v) && v >= 1 && v <= MAX_PORT, {
      message: t("synthetics.validation.portInvalid", { max: MAX_PORT }),
    });

const basicAuth = (t: Translate) =>
  z
    .object({ type: z.string(), username: z.string().optional() })
    .refine((auth) => auth.type !== "basic" || !!auth.username?.trim(), {
      path: ["username"],
      message: t("synthetics.validation.usernameRequired"),
    });

/** The type's own rules, keyed as the check holds them so an issue path names its field. */
function typeShape(t: Translate, type: ProtocolCheckType): z.ZodRawShape {
  const timeout_ms = timeoutMs(t);
  const port = portNumber(t);
  switch (type) {
    case "http":
      return { http: z.object({ timeout_ms }), auth: basicAuth(t).optional() };
    case "tcp":
      return { tcp: z.object({ port, timeout_ms }) };
    case "tls":
      return { tls: z.object({ port, timeout_ms }) };
    case "ssh":
      // An empty password or key is valid: the probe then only checks that SSH answers.
      return {
        ssh: z.object({
          port,
          timeout_ms,
          username: requiredText(t("synthetics.validation.usernameRequired")),
        }),
      };
  }
}

export const makeProtocolCheckSaveSchema = (t: Translate, type: ProtocolCheckType) =>
  z.object({
    name: checkName(t),
    url:
      type === "http"
        ? httpUrlOrTemplate(t, t("synthetics.validation.targetUrlRequired"))
        : hostTarget(t),
    locations: z.array(z.string()).min(1, t("synthetics.validation.locationsRequired")),
    schedule: checkSchedule(t),
    ...typeShape(t, type),
  });
