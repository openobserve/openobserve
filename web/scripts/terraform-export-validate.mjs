#!/usr/bin/env node
// Validates the Terraform export's generated project against a provider built from source:
// node scripts/terraform-export-validate.mjs <provider-repo> [terraform|tofu]
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = process.argv[2];
const tool = process.argv[3] ?? "terraform";
if (!repo) {
  console.error(
    "usage: node scripts/terraform-export-validate.mjs <provider-repo> [terraform|tofu]",
  );
  process.exit(2);
}
const binDir = mkdtempSync(join(tmpdir(), "tf-provider-"));
execFileSync("go", ["build", "-o", join(binDir, "terraform-provider-openobserve"), "."], {
  cwd: resolve(repo),
  stdio: "inherit",
  // The provider's go.mod can ask for a newer Go than the one installed.
  env: { GOTOOLCHAIN: "auto", ...process.env },
});
execFileSync(
  "npx",
  ["vitest", "run", "src/utils/terraformExport/terraformValidate.spec.ts", "--reporter=verbose"],
  {
    stdio: "inherit",
    env: { ...process.env, TF_EXPORT_PROVIDER_DIR: binDir, TF_EXPORT_TOOL: tool },
  },
);
