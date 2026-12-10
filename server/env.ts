/**
 * Reads an API key from the environment, ignoring template placeholders such as
 * MY_GEMINI_API_KEY, your-key, or an unresolved ${VAR} / ${env:VAR} left by a plugin config.
 */
export function envKey(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^MY_|^your[-_]/i.test(v) || /^\$\{.*\}$/.test(v)) return undefined;
  return v;
}
