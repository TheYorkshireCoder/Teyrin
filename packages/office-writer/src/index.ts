import { buildWordDocument } from "./docx.js";
import type { DocumentPlanV1 } from "./plan.js";
import { buildPresentation } from "./pptx.js";
import { buildWorkbook } from "./xlsx.js";

export * from "./cells.js";
export * from "./charts-svg.js";
export * from "./diagram-svg.js";
export * from "./deliverable-bundle.js";
export * from "./document-normalize.js";
export {
  fromStoredFormula,
  SUPPORTED_FUNCTIONS,
  toStoredFormula,
  unsupportedFunctions,
} from "./functions.js";
export * from "./locale.js";
export * from "./number-format.js";
export * from "./layout-repair.js";
export * from "./quality-audit.js";
export * from "./templates.js";
export * from "./workbook-read.js";
export { DOCUMENT_THEME } from "./docx.js";
export {
  buildDocumentHtml,
  documentPrintChrome,
  documentStylesheet,
} from "./html.js";
export {
  editOfficeFile,
  parseFields,
  type EditOperationV1,
  type EditResultV1,
} from "./edit.js";
export * from "./plan.js";
export { BUILT_IN_LANGUAGES, printedWords } from "./printed-words.js";
export * from "./priced/index.js";
export * from "./programme/index.js";
export {
  auditPresentationLayout,
  computeSlideLayoutBoxes,
  expandOvercrowdedSlidesV1,
  PRESENTATION_THEMES,
  type PresentationPaletteV1,
  type SlideBox,
  type SlideLayoutPlacementV1,
} from "./pptx.js";
export {
  verifyWorkbookFormulas,
  type WorkbookFormulaCheckResultV1,
} from "./xlsx.js";

export type OfficeFormatV1 = "docx" | "pptx" | "xlsx";

export const OFFICE_MEDIA_TYPES = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
} as const;

export interface BuiltOfficeFileV1 {
  readonly bytes: Uint8Array;
  readonly format: OfficeFormatV1;
  readonly title: string;
}

/** Builds the Office file a checked plan describes. */
export async function buildOfficeFile(
  plan: DocumentPlanV1,
  options?: { readonly includePresentationCover?: boolean },
): Promise<BuiltOfficeFileV1> {
  switch (plan.kind) {
    case "document":
      return {
        bytes: await buildWordDocument(plan),
        format: "docx",
        title: plan.title,
      };
    case "presentation":
      return {
        bytes: await buildPresentation(plan, options?.includePresentationCover),
        format: "pptx",
        title: plan.title,
      };
    case "spreadsheet":
      return { bytes: buildWorkbook(plan), format: "xlsx", title: plan.title };
  }
}
export { currencyDecimals } from "./locale.js";
export * from "./preview/index.js";
