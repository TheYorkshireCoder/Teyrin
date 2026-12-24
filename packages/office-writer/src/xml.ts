/** Text made safe for an XML text node or attribute. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

export const XML_HEADER =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

export const NS = {
  a: "http://schemas.openxmlformats.org/drawingml/2006/main",
  c: "http://schemas.openxmlformats.org/drawingml/2006/chart",
  contentTypes: "http://schemas.openxmlformats.org/package/2006/content-types",
  officeRelationships:
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  packageRelationships:
    "http://schemas.openxmlformats.org/package/2006/relationships",
  spreadsheet: "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  wordprocessing:
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  xdr: "http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing",
} as const;
