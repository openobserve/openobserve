// Copyright 2026 OpenObserve Inc.

import type { I18nText } from "@/types/i18n";

export type InputSize = "xs" | "sm" | "md";

/**
 * Semantic field width — maps to pre-defined CSS tokens.
 * - `xs`   ~120px  zip codes, CVV, short numbers
 * - `sm`   ~200px  dates, narrow labels
 * - `md`   ~280px  names, phone numbers
 * - `lg`   ~400px  emails, full addresses
 * - `full` 100%    fills the container (default)
 */
export type FieldWidth = "xs" | "sm" | "md" | "lg" | "full";

export type InputType =
  | "text"
  | "password"
  | "email"
  | "number"
  | "search"
  | "url"
  | "tel"
  | "date"
  | "datetime-local"
  | "textarea";

export interface InputProps {
  /** Bound value */
  modelValue?: string | number;
  /** v-model modifiers passthrough for number/trim semantics */
  modelModifiers?: {
    number?: boolean;
    trim?: boolean;
  };
  /** HTML input type — use `textarea` for a multi-line field */
  type?: InputType;
  /** Floating / static label */
  label?: I18nText;
  /** Placeholder text */
  placeholder?: I18nText;
  /** Helper text displayed below the field */
  helpText?: I18nText;
  /** Error message — when provided the field shows error styling */
  errorMessage?: I18nText;
  /** Marks the field as being in an error state without a message */
  error?: boolean;
  /** Text prefix rendered inside the field (left) */
  prefix?: string;
  /** Text suffix rendered inside the field (right) */
  suffix?: string;
  /** Shows a ✕ button to clear the field */
  clearable?: boolean;
  /**
   * Adds a show/hide toggle to a `type="password"` field. Ignored for every
   * other type — revealing a value only means anything when it starts masked.
   */
  revealable?: boolean;
  /** Prevents value editing */
  readonly?: boolean;
  /** Prevents interaction */
  disabled?: boolean;
  /** Marks the field required — renders a `*` after the label (no manual ` *`). */
  required?: boolean;
  /** Focuses the input on mount */
  autofocus?: boolean;
  /** Debounce delay in milliseconds before emitting model updates */
  debounce?: number;
  /** Auto-resize textarea height to fit content */
  autogrow?: boolean;
  /** Input mask compatibility (supports `time`, `fulltime`, `DD-MM-YYYY`) */
  mask?: string;
  /** Maximum character length — shows a counter when set */
  maxlength?: number;
  /** Minimum value — `type="number"`/`"date"`/`"datetime-local"` only */
  min?: number | string;
  /** Maximum value — `type="number"`/`"date"`/`"datetime-local"` only */
  max?: number | string;
  /** Step increment — `type="number"` only */
  step?: number | string;
  /** Rows for textarea type */
  rows?: number;
  /** Control size */
  size?: InputSize;
  /** HTML id */
  id?: string;
  /** HTML name */
  name?: string;
  /** HTML autocomplete */
  autocomplete?: string;
  /** HTML spellcheck; a string so an absent prop leaves the browser default. */
  spellcheck?: "true" | "false";
  /**
   * Semantic field width — controls how wide the component renders.
   * Defaults to `"full"` (fills the container).
   * @see FieldWidth
   */
  width?: FieldWidth;
  /**
   * Sizes the field to its value or placeholder, from a 4rem floor up to its container's width.
   * Takes the place of `width`.
   */
  fitContent?: boolean;
  /**
   * Position of the label: 'outside' renders above the field (default),
   * 'inside' renders as a compact floating mini-label inside the field border.
   */
  labelPosition?: "inside" | "outside";
  /** Extra attributes for the native control (an accessible name, `aria-describedby`) where no visible label fits. */
  inputAttrs?: Record<string, string | number | boolean | undefined>;
}

export interface InputEmits {
  (_e: "update:modelValue", _value: string | number): void;
  (_e: "clear"): void;
  (_e: "blur", _event: FocusEvent): void;
  (_e: "focus", _event: FocusEvent): void;
  (_e: "keydown", _event: KeyboardEvent): void;
  (_e: "keyup", _event: KeyboardEvent): void;
  (_e: "keypress", _event: KeyboardEvent): void;
  (_e: "paste", _event: ClipboardEvent): void;
}

export interface InputSlots {
  /** Icon placed inside the border on the left — matches OButton's `#icon-left` pattern */
  "icon-left"?: () => unknown;
  /** Icon placed inside the border on the right — matches OButton's `#icon-right` pattern */
  "icon-right"?: () => unknown;
  /** Text prefix rendered inside the field (left) */
  prefix?: () => unknown;
  /** Text suffix rendered inside the field (right) */
  suffix?: () => unknown;
  /**
   * Tooltip content rendered inside an info icon in the label area.
   * Provide a tooltip element as the slot content.
   */
  tooltip?: () => unknown;
  /** Content rendered after the field, outside the border */
  append?: () => unknown;
}
