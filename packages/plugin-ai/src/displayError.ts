import type { I18nText, I18nValues } from "@keymaster/contracts";

export class AiDisplayError extends Error {
  readonly display: I18nText;

  constructor(key: string, fallback: string, values?: I18nValues) {
    super(fallback);
    this.display = { key: `ai.error.${key}`, fallback, values };
  }
}

export function aiErrorText(error: unknown, fallback: I18nText): I18nText {
  if (error instanceof AiDisplayError) return error.display;
  return error instanceof Error ? error.message : fallback;
}
