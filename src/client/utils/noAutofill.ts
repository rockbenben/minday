export const NO_AUTOFILL_DATA_ATTRS = {
  'data-lpignore': 'true',
  'data-1p-ignore': 'true',
  'data-bwignore': 'true',
  'data-protonpass-ignore': 'true',
  'data-form-type': 'other',
} as const;

export const NO_AUTOFILL_INPUT_PROPS = {
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'none',
  spellCheck: false,
  ...NO_AUTOFILL_DATA_ATTRS,
} as const;

/**
 * Stamps non-autofill attributes directly onto an underlying DOM `<input>` element
 * (for Ant Design controls like `<Select showSearch>` that attach `data-*` to a wrapper `<div>`).
 */
export function applyNoAutofillToElement(
  input: HTMLInputElement | null,
  name?: string,
): void {
  if (!input) return;
  input.setAttribute('autocomplete', 'off');
  input.setAttribute('autocorrect', 'off');
  input.setAttribute('autocapitalize', 'none');
  input.setAttribute('spellcheck', 'false');
  for (const [attr, value] of Object.entries(NO_AUTOFILL_DATA_ATTRS)) {
    input.setAttribute(attr, value);
  }
  if (name) {
    input.setAttribute('name', name);
  }
}
