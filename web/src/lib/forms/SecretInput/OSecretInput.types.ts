// Copyright 2026 OpenObserve Inc.

import type { I18nText } from "@/types/i18n";

/** `unchanged` keeps the stored value, `replacing` overwrites it on save, `new` has none stored yet. */
export type SecretInputState = "unchanged" | "replacing" | "new";

export interface SecretInputProps {
  /** `null` means unchanged, including an empty field while replacing, so a stored secret is never cleared. */
  modelValue: string | null;
  state: SecretInputState;
  label: I18nText;
  unchangedLabel: I18nText;
  replaceLabel: I18nText;
  keepLabel: I18nText;
  willReplaceLabel: I18nText;
  /** Required while `revealable`; names the show and hide toggle. */
  showLabel?: I18nText;
  hideLabel?: I18nText;
  /** `false` drops the show toggle, for values the product never displays, even to their author. */
  revealable?: boolean;
  placeholder?: I18nText;
  /** Hint under the field while it has no error; not shown in the unchanged state. */
  helpText?: I18nText;
  required?: boolean;
  disabled?: boolean;
  error?: boolean;
  errorMessage?: I18nText;
  /** `false` hides the way back to the stored value, for when keeping it would be refused. */
  keepable?: boolean;
  dataTest: string;
}

export interface SecretInputEmits {
  (e: "update:modelValue", value: string | null): void;
  (e: "update:state", value: SecretInputState): void;
  (e: "blur"): void;
}
