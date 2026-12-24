/**
 * Builds a single consistent display filename for artifacts across chat cards,
 * preview dialogs, accessible labels, and download buttons — preventing double
 * extensions such as "Q4 Strategy Brief.docx.docx".
 */
export function formatArtifactDisplayFilename(
  title: string,
  extension?: string,
): string {
  const trimmed = title.trim();
  const rawExt = extension?.trim().replace(/^\.+/u, "") ?? "";

  if (!trimmed) {
    return rawExt ? `artifact.${rawExt}` : "artifact";
  }

  if (!rawExt) {
    // Collapse accidental doubled trailing extension like "Brief.docx.docx".
    return trimmed.replace(/(\.[a-z0-9]{1,8})\1+$/iu, "$1");
  }

  const normalizedExt = `.${rawExt}`;
  const lowerExt = normalizedExt.toLowerCase();
  let base = trimmed;

  while (base.toLowerCase().endsWith(`${lowerExt}${lowerExt}`)) {
    base = base.slice(0, -normalizedExt.length);
  }

  if (base.toLowerCase().endsWith(lowerExt)) {
    return base;
  }

  return `${base}${normalizedExt}`;
}
