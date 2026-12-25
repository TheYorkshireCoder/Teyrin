import * as electronRuntime from "electron";

/**
 * The country this computer is set to, such as GB or US, for the paper size
 * and currency of a document when the request doesn't say.
 */
export function systemCountry(): string | undefined {
  const { app } = electronRuntime as unknown as Partial<typeof electronRuntime>;
  try {
    const code = app?.getLocaleCountryCode?.().toUpperCase();
    return code && /^[A-Z]{2}$/u.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}
