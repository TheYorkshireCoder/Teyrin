/*
 * File previews drawn from the file's own formatting, on any computer, with
 * no Office, LibreOffice or sandbox. Pages are script-free HTML for the
 * app's locked-down drawing window.
 */
import { PackageReader, type OfficePreviewPageV1 } from "./package.js";
import { readWorkbookView, sheetPreviewPages } from "./sheet-view.js";
import { slidePreviewPages } from "./slide-html.js";
import { drawWordFile, type WordPreviewV1 } from "./word-html.js";

export type { OfficePreviewPageV1 } from "./package.js";
export {
  MAX_SHEET_VIEW_COLUMNS,
  MAX_SHEET_VIEW_ROWS,
  readDelimitedView,
  readWorkbookView,
  type SheetCellStyleV1,
  type SheetViewCellV1,
  type SheetViewChartV1,
  type SheetViewRowV1,
  type SheetViewV1,
  type WorkbookViewV1,
} from "./sheet-view.js";
export type { WordPreviewV1 } from "./word-html.js";

export const MAX_OFFICE_PREVIEW_PAGES = 20;

export type OfficePreviewPlanV1 =
  | { readonly kind: "document"; readonly word: WordPreviewV1 }
  | {
      readonly kind: "pages";
      readonly pages: readonly OfficePreviewPageV1[];
    };

export function planOfficePreview(
  format: "docx" | "pptx" | "xlsx",
  bytes: Uint8Array,
): OfficePreviewPlanV1 {
  if (format === "xlsx")
    return {
      kind: "pages",
      pages: sheetPreviewPages(
        readWorkbookView(bytes),
        MAX_OFFICE_PREVIEW_PAGES,
      ),
    };
  const reader = new PackageReader(bytes);
  return format === "docx"
    ? { kind: "document", word: drawWordFile(reader) }
    : {
        kind: "pages",
        pages: slidePreviewPages(reader, MAX_OFFICE_PREVIEW_PAGES),
      };
}
