import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { DataClassification } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type {
  DocumentBlockV1,
  DocumentPlanV1,
  ParsedWorkbookCellV1,
  ParsedWorkbookDataV1,
  ParsedWorkbookSheetV1,
} from "@teyrin/office-writer" with { "resolution-mode": "import" };

export const WORK_STUDIO_SCHEMA_VERSION = 1 as const;

export interface WorkStudioEditableControlV1 {
  readonly cellRef: string;
  readonly currency?: string;
  readonly label: string;
  readonly max: number;
  readonly min: number;
  readonly rowLabel?: string;
  readonly step: number;
  readonly unit?: string;
  readonly value: number;
}

export interface WorkStudioMetricV1 {
  readonly currency?: string;
  readonly formattedValue: string;
  readonly id: string;
  readonly label: string;
  readonly numericValue?: number;
  readonly sourceRef: string;
  readonly unit?: string;
  readonly value: number | string;
}

export interface WorkStudioChartSeriesV1 {
  readonly currency?: string;
  readonly name: string;
  readonly unit?: string;
  readonly values: readonly (number | null)[];
}

export interface WorkStudioChartDataV1 {
  readonly categories: readonly string[];
  readonly series: readonly WorkStudioChartSeriesV1[];
  readonly title: string;
}

export interface WorkStudioDependencyNodeV1 {
  readonly artifactId?: string;
  readonly fileId?: string;
  readonly format: string;
  readonly id: string;
  readonly kind: "deliverable" | "source";
  readonly label: string;
  readonly revisionId: number;
  readonly sourceHash?: string;
  readonly stale: boolean;
}

export interface WorkStudioCellDiffV1 {
  readonly cellRef: string;
  readonly label: string;
  readonly nextValue: number | string | null;
  readonly previousValue: number | string | null;
  readonly sheetName: string;
}

export interface WorkStudioRevisionV1 {
  readonly createdAt: string;
  readonly edits: readonly WorkStudioCellDiffV1[];
  readonly metrics: readonly WorkStudioMetricV1[];
  readonly note?: string;
  readonly revision: number;
  readonly sheetName: string;
  readonly sourceFileId: string;
  readonly sourceHash: string;
  readonly xmlPreview: string;
}

export interface WorkStudioCompareDiffV1 {
  readonly cellDiffs: readonly WorkStudioCellDiffV1[];
  readonly fromRevision: number;
  readonly metricDiffs: readonly {
    readonly fromFormatted: string;
    readonly label: string;
    readonly numericDelta?: number;
    readonly toFormatted: string;
  }[];
  readonly toRevision: number;
}

export interface WorkStudioSourceSummaryV1 {
  readonly contentHash: string;
  readonly displayName: string;
  readonly fileId: string;
  readonly format: "csv" | "tsv" | "xlsx";
  readonly mediaType: string;
}

export interface WorkStudioProjectStateV1 {
  readonly chart?: WorkStudioChartDataV1;
  readonly compare?: WorkStudioCompareDiffV1;
  readonly conflictMessage?: string;
  readonly currentRevision: number;
  readonly dependencies: readonly WorkStudioDependencyNodeV1[];
  readonly editableControls: readonly WorkStudioEditableControlV1[];
  readonly empty: boolean;
  readonly hasSpreadsheet: boolean;
  readonly lastExportErrors?: Readonly<Record<string, string>>;
  readonly metrics: readonly WorkStudioMetricV1[];
  readonly nonSpreadsheetFiles: readonly {
    readonly displayName: string;
    readonly fileId: string;
    readonly mediaType: string;
  }[];
  readonly projectId: string;
  readonly projectName: string;
  readonly publishedRevision: number;
  readonly redoAvailable?: boolean;
  readonly revisions: readonly WorkStudioRevisionV1[];
  readonly schemaVersion: typeof WORK_STUDIO_SCHEMA_VERSION;
  readonly selectedSheetName?: string;
  readonly selectedSourceFileId?: string;
  readonly sheets: readonly ParsedWorkbookSheetV1[];
  readonly sourceModifiedExternally: boolean;
  readonly sources: readonly WorkStudioSourceSummaryV1[];
  readonly xmlPreview: string;
}

export interface WorkStudioFileEntryV1 {
  readonly classification?: DataClassification;
  readonly displayName: string;
  readonly fileId: string;
  readonly mediaType: string;
  readonly projectId?: string | null;
}

export interface WorkStudioFileBytesV1 {
  readonly bytes: Uint8Array;
  readonly displayName: string;
  readonly fileId: string;
  readonly mediaType: string;
  readonly sha256: string;
}

export interface WorkStudioArtifactEntryV1 {
  readonly artifactId: string;
  readonly createdAt: string;
  readonly format: string;
  readonly projectId?: string | null;
  readonly title: string;
}

export interface WorkStudioGeneratedDeliverableV1 {
  readonly artifactId: string;
  readonly format: string;
  readonly title: string;
}

export interface WorkStudioHostAdapterV1 {
  readonly createDeliverable?: (input: {
    readonly format: "docx" | "pdf" | "pptx" | "xlsx" | "xml";
    readonly plan?: DocumentPlanV1;
    readonly projectId: string;
    readonly title: string;
    readonly xmlContent?: string;
  }) => Promise<WorkStudioGeneratedDeliverableV1 | undefined>;
  readonly listProjectArtifacts: (
    projectId: string,
  ) => readonly WorkStudioArtifactEntryV1[];
  readonly listProjectFiles: (
    projectId: string,
  ) => readonly WorkStudioFileEntryV1[];
  readonly readFileBytes: (
    projectId: string,
    fileId: string,
  ) => WorkStudioFileBytesV1 | undefined;
  readonly writeEditedWorkbook?: (input: {
    readonly bytes: Uint8Array;
    readonly displayName: string;
    readonly fileId: string;
    readonly projectId: string;
    readonly replaceOriginal: boolean;
  }) => Promise<
    { readonly fileId: string; readonly sha256: string } | undefined
  >;
}

interface PersistedDeliverableLinkV1 {
  readonly artifactId: string;
  readonly format: string;
  readonly revisionId: number;
  readonly sourceFileId: string;
  readonly sourceHash: string;
  readonly title: string;
}

interface PersistedWorkStudioStateV1 {
  readonly deliverables: readonly PersistedDeliverableLinkV1[];
  readonly editsByFile: Readonly<
    Record<
      string,
      Readonly<Record<string, Readonly<Record<string, number | string | null>>>>
    >
  >;
  readonly knownSourceHashes: Readonly<Record<string, string>>;
  readonly lastExportErrors?: Readonly<Record<string, string>>;
  readonly publishedRevision: number;
  readonly redoStack?: readonly WorkStudioRevisionV1[];
  readonly revisions: readonly WorkStudioRevisionV1[];
  readonly schemaVersion: typeof WORK_STUDIO_SCHEMA_VERSION;
  readonly selectedSheetByFile: Readonly<Record<string, string>>;
  readonly selectedSourceFileId?: string;
  readonly supersededArtifactIds?: readonly string[];
}

export class WorkStudioConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkStudioConflictError";
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function sanitizeFileKey(projectId: string): string {
  const clean = projectId.replace(/[^A-Za-z0-9._-]+/gu, "_").slice(0, 96);
  return clean || "default";
}

function tabularFormatOf(file: {
  readonly displayName: string;
  readonly mediaType: string;
}): "csv" | "tsv" | "xlsx" | undefined {
  const lower = file.displayName.toLowerCase();
  if (
    lower.endsWith(".xlsx") ||
    file.mediaType ===
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    return "xlsx";
  }
  if (lower.endsWith(".csv") || file.mediaType === "text/csv") return "csv";
  if (
    lower.endsWith(".tsv") ||
    file.mediaType === "text/tab-separated-values"
  ) {
    return "tsv";
  }
  return undefined;
}

function formatNumberValue(
  value: number,
  options: {
    readonly currency?: string;
    readonly isPercent?: boolean;
    readonly unit?: string;
  },
): string {
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString("en-GB", {
    maximumFractionDigits: Number.isInteger(abs) && !options.currency ? 0 : 2,
    minimumFractionDigits: options.currency ? 2 : 0,
  });
  const sign = value < 0 ? "-" : "";
  if (options.currency) {
    return `${sign}${options.currency}${formatted}`;
  }
  if (options.isPercent || options.unit === "%") {
    return `${sign}${formatted}%`;
  }
  return options.unit
    ? `${sign}${formatted} ${options.unit}`
    : `${sign}${formatted}`;
}

function formatCellValue(cell: ParsedWorkbookCellV1): string {
  if (cell.missing || cell.computed === null || cell.computed === "")
    return "—";
  if (typeof cell.computed === "number" && Number.isFinite(cell.computed)) {
    return formatNumberValue(cell.computed, {
      ...(cell.currency ? { currency: cell.currency } : {}),
      ...(cell.isPercent ? { isPercent: true } : {}),
      ...(cell.unit ? { unit: cell.unit } : {}),
    });
  }
  return String(cell.computed);
}

function isSummaryRowLabel(text: string): boolean {
  return /^(total|subtotal|grand\s+total|net\s+total|summary|balance)\b/iu.test(
    text.trim(),
  );
}

function buildEditableControls(
  sheet: ParsedWorkbookSheetV1,
): WorkStudioEditableControlV1[] {
  const controls: WorkStudioEditableControlV1[] = [];
  const dataRows = sheet.rows.slice(1);
  for (const row of dataRows) {
    const rowLabelCell = row[0];
    const rowLabel =
      rowLabelCell && !rowLabelCell.missing && rowLabelCell.computed !== null
        ? String(rowLabelCell.computed).trim()
        : "";
    if (rowLabel && isSummaryRowLabel(rowLabel)) continue;
    for (const cell of row) {
      if (!cell.editable || typeof cell.raw !== "number") continue;
      const profile = sheet.columns[cell.col - 1];
      if (!profile || profile.kind === "date") continue;
      const val = cell.raw;
      const span = Math.max(10, Math.abs(val) * 0.5);
      const min = val < 0 || profile.hasNegative ? Math.floor(val - span) : 0;
      const max = Math.ceil(Math.max(val + span, min + 10));
      const step = Number.isInteger(val) ? 1 : 0.5;
      const label = rowLabel
        ? `${rowLabel} · ${profile.name}`
        : `${profile.name} (${cell.ref})`;
      const unit = cell.unit ?? profile.unit;
      const currency = cell.currency ?? profile.currency;
      controls.push({
        cellRef: cell.ref,
        ...(currency ? { currency } : {}),
        label,
        max,
        min,
        ...(rowLabel ? { rowLabel } : {}),
        step,
        ...(unit ? { unit } : {}),
        value: val,
      });
      if (controls.length >= 12) return controls;
    }
  }
  return controls;
}

function buildMetrics(
  sheet: ParsedWorkbookSheetV1,
  baseWorkbook?: ParsedWorkbookDataV1,
): WorkStudioMetricV1[] {
  const metrics: WorkStudioMetricV1[] = [];
  // Prefer explicit formula cells in summary rows first
  for (const row of sheet.rows.slice(1)) {
    const first = row[0]?.computed ? String(row[0].computed).trim() : "";
    for (const cell of row) {
      if (
        cell.formula &&
        typeof cell.computed === "number" &&
        Number.isFinite(cell.computed) &&
        (isSummaryRowLabel(first) || sheet.formulaCount <= 4)
      ) {
        const colProfile = sheet.columns[cell.col - 1];
        const currency = cell.currency ?? colProfile?.currency;
        const unit = cell.unit ?? colProfile?.unit;
        const isPercent = Boolean(
          cell.isPercent || colProfile?.kind === "percent",
        );
        const label =
          first && !isSummaryRowLabel(first)
            ? `${first} (${colProfile?.name ?? cell.ref})`
            : colProfile?.name
              ? `${first || "Total"} ${colProfile.name}`.trim()
              : cell.ref;
        metrics.push({
          ...(currency ? { currency } : {}),
          formattedValue: formatNumberValue(cell.computed, {
            ...(currency ? { currency } : {}),
            ...(isPercent ? { isPercent: true } : {}),
            ...(unit ? { unit } : {}),
          }),
          id: `cell_${cell.ref}`,
          label,
          numericValue: cell.computed,
          sourceRef: `${sheet.name}!${cell.ref}`,
          ...(unit ? { unit } : {}),
          value: cell.computed,
        });
        if (metrics.length >= 4) return metrics;
      }
    }
  }

  // Otherwise derive aggregates from real numeric columns
  for (const col of sheet.columns) {
    if (
      (col.kind === "currency" ||
        col.kind === "number" ||
        col.kind === "percent") &&
      col.sum !== undefined
    ) {
      const value = col.kind === "percent" ? (col.average ?? col.sum) : col.sum;
      const prefix = col.kind === "percent" ? "Avg" : "Total";
      metrics.push({
        ...(col.currency ? { currency: col.currency } : {}),
        formattedValue: formatNumberValue(value, {
          ...(col.currency ? { currency: col.currency } : {}),
          isPercent: col.kind === "percent",
          ...(col.unit ? { unit: col.unit } : {}),
        }),
        id: `col_${col.index}`,
        label: `${prefix} ${col.name}`,
        numericValue: value,
        sourceRef: `${sheet.name}!Col${col.index + 1}`,
        ...(col.unit ? { unit: col.unit } : {}),
        value,
      });
      if (metrics.length >= 4) return metrics;
    }
  }

  // Date/milestone or non-numeric sheets still produce accurate structural facts
  if (metrics.length === 0) {
    const dataCount = Math.max(0, sheet.rows.length - 1);
    metrics.push({
      formattedValue: String(dataCount),
      id: "row_count",
      label: "Records",
      numericValue: dataCount,
      sourceRef: `${sheet.name}!A1`,
      value: dataCount,
    });
    const dateCol = sheet.columns.find((c) => c.kind === "date");
    if (dateCol) {
      const dates = sheet.rows
        .slice(1)
        .map((r) => r[dateCol.index]?.computed)
        .filter((v): v is string => typeof v === "string" && v.trim() !== "")
        .sort();
      if (dates.length > 0) {
        metrics.push({
          formattedValue: dates[0]!,
          id: "earliest_date",
          label: `Earliest ${dateCol.name}`,
          sourceRef: `${sheet.name}!Col${dateCol.index + 1}`,
          value: dates[0]!,
        });
        metrics.push({
          formattedValue: dates[dates.length - 1]!,
          id: "latest_date",
          label: `Latest ${dateCol.name}`,
          sourceRef: `${sheet.name}!Col${dateCol.index + 1}`,
          value: dates[dates.length - 1]!,
        });
      }
    }
    if (baseWorkbook && baseWorkbook.sheets.length > 1) {
      metrics.push({
        formattedValue: String(baseWorkbook.sheets.length),
        id: "sheet_count",
        label: "Worksheets",
        numericValue: baseWorkbook.sheets.length,
        sourceRef: "Workbook",
        value: baseWorkbook.sheets.length,
      });
    }
  }

  return metrics;
}

function buildChartData(
  sheet: ParsedWorkbookSheetV1,
): WorkStudioChartDataV1 | undefined {
  const numericCols = sheet.columns.filter(
    (c) =>
      (c.kind === "currency" || c.kind === "number" || c.kind === "percent") &&
      c.nonEmptyCount > 0,
  );
  if (numericCols.length === 0) return undefined;
  const labelCol =
    sheet.columns.find((c) => c.kind === "text" || c.kind === "date") ??
    sheet.columns[0]!;
  const dataRows = sheet.rows
    .slice(1)
    .filter((row) => {
      const label = row[labelCol.index]?.computed;
      return (
        label !== null &&
        label !== undefined &&
        String(label).trim() !== "" &&
        !isSummaryRowLabel(String(label))
      );
    })
    .slice(0, 14);
  if (dataRows.length === 0) return undefined;

  const categories = dataRows.map((row, idx) => {
    const val = row[labelCol.index]?.computed;
    return val !== null && val !== undefined && String(val).trim() !== ""
      ? String(val)
      : `Row ${idx + 1}`;
  });

  const series: WorkStudioChartSeriesV1[] = numericCols
    .slice(0, 4)
    .map((col) => ({
      ...(col.currency ? { currency: col.currency } : {}),
      name: col.name,
      ...(col.unit ? { unit: col.unit } : {}),
      values: dataRows.map((row) => {
        const cell = row[col.index];
        if (!cell || cell.missing || cell.computed === null) return null;
        return typeof cell.computed === "number" &&
          Number.isFinite(cell.computed)
          ? cell.computed
          : null;
      }),
    }));

  return {
    categories,
    series,
    title: `${sheet.name} overview`,
  };
}

function buildDynamicXmlExport(input: {
  readonly metrics: readonly WorkStudioMetricV1[];
  readonly projectName: string;
  readonly revision: number;
  readonly sheet: ParsedWorkbookSheetV1;
  readonly sourceName: string;
}): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<workstudio project="${escapeXml(input.projectName)}" source="${escapeXml(input.sourceName)}" sheet="${escapeXml(input.sheet.name)}" revision="${input.revision}">`,
    "  <metrics>",
  ];
  for (const m of input.metrics) {
    const attrs = [
      `id="${escapeXml(m.id)}"`,
      `label="${escapeXml(m.label)}"`,
      `sourceRef="${escapeXml(m.sourceRef)}"`,
      ...(m.currency ? [`currency="${escapeXml(m.currency)}"`] : []),
      ...(m.unit ? [`unit="${escapeXml(m.unit)}"`] : []),
    ].join(" ");
    lines.push(`    <metric ${attrs}>${escapeXml(m.formattedValue)}</metric>`);
  }
  lines.push("  </metrics>", "  <rows>");
  for (const row of input.sheet.rows.slice(1, 25)) {
    const rowAttrs = row[0]?.row ? ` row="${row[0].row}"` : "";
    lines.push(`    <row${rowAttrs}>`);
    row.forEach((cell, colIdx) => {
      const colName = input.sheet.columns[colIdx]?.name ?? `Col${colIdx + 1}`;
      const val = cell.missing ? "" : formatCellValue(cell);
      lines.push(
        `      <cell ref="${escapeXml(cell.ref)}" column="${escapeXml(colName)}">${escapeXml(val)}</cell>`,
      );
    });
    lines.push("    </row>");
  }
  lines.push("  </rows>", "</workstudio>");
  return lines.join("\n");
}

function emptyPersistedState(): PersistedWorkStudioStateV1 {
  return {
    deliverables: [],
    editsByFile: {},
    knownSourceHashes: {},
    publishedRevision: 1,
    revisions: [],
    schemaVersion: WORK_STUDIO_SCHEMA_VERSION,
    selectedSheetByFile: {},
  };
}

export class WorkStudioServiceV1 {
  readonly #adapter: WorkStudioHostAdapterV1;
  readonly #now: () => string;
  readonly #storageDir: string;

  public constructor(options: {
    readonly adapter: WorkStudioHostAdapterV1;
    readonly now?: () => string;
    readonly storageDirectory: string;
  }) {
    this.#adapter = options.adapter;
    this.#storageDir = options.storageDirectory;
    this.#now = options.now ?? (() => new Date().toISOString());
    mkdirSync(this.#storageDir, { recursive: true });
  }

  #stateFilePath(projectId: string): string {
    return join(this.#storageDir, `${sanitizeFileKey(projectId)}.json`);
  }

  #loadPersisted(projectId: string): PersistedWorkStudioStateV1 {
    const path = this.#stateFilePath(projectId);
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedWorkStudioStateV1>;
      if (parsed.schemaVersion !== WORK_STUDIO_SCHEMA_VERSION) {
        return emptyPersistedState();
      }
      return {
        deliverables: Array.isArray(parsed.deliverables)
          ? parsed.deliverables
          : [],
        editsByFile: parsed.editsByFile ?? {},
        knownSourceHashes: parsed.knownSourceHashes ?? {},
        ...(parsed.lastExportErrors &&
        typeof parsed.lastExportErrors === "object" &&
        !Array.isArray(parsed.lastExportErrors)
          ? { lastExportErrors: parsed.lastExportErrors }
          : {}),
        publishedRevision:
          typeof parsed.publishedRevision === "number" &&
          parsed.publishedRevision >= 1
            ? parsed.publishedRevision
            : 1,
        ...(Array.isArray(parsed.redoStack)
          ? { redoStack: parsed.redoStack }
          : {}),
        revisions: Array.isArray(parsed.revisions) ? parsed.revisions : [],
        schemaVersion: WORK_STUDIO_SCHEMA_VERSION,
        selectedSheetByFile: parsed.selectedSheetByFile ?? {},
        ...(parsed.selectedSourceFileId
          ? { selectedSourceFileId: parsed.selectedSourceFileId }
          : {}),
        ...(Array.isArray(parsed.supersededArtifactIds)
          ? { supersededArtifactIds: parsed.supersededArtifactIds }
          : {}),
      };
    } catch {
      return emptyPersistedState();
    }
  }

  #savePersisted(projectId: string, state: PersistedWorkStudioStateV1): void {
    const target = this.#stateFilePath(projectId);
    mkdirSync(dirname(target), { recursive: true });
    const temp = `${target}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(state, null, 2), "utf8");
    renameSync(temp, target);
  }

  async #parseTabularFile(file: {
    readonly bytes: Uint8Array;
    readonly displayName: string;
    readonly format: "csv" | "tsv" | "xlsx";
  }): Promise<ParsedWorkbookDataV1> {
    const writer = await import("@teyrin/office-writer");
    if (file.format === "xlsx") {
      return writer.parseWorkbookDataV1(file.bytes);
    }
    const text = Buffer.from(file.bytes).toString("utf8");
    const sheetTitle = file.displayName.replace(/\.(csv|tsv)$/iu, "") || "Data";
    return writer.parseDelimitedTableV1(
      text,
      file.format === "tsv" ? "\t" : ",",
      sheetTitle,
    );
  }

  public async loadProject(input: {
    readonly projectId: string;
    readonly projectName?: string;
    readonly sheetName?: string;
    readonly sourceFileId?: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    const projectName = input.projectName || "Project";
    let persisted = this.#loadPersisted(projectId);

    const files = this.#adapter.listProjectFiles(projectId);
    const supersededSet = new Set(persisted.supersededArtifactIds ?? []);
    const artifacts = this.#adapter
      .listProjectArtifacts(projectId)
      .filter((art) => !supersededSet.has(art.artifactId));

    const sources: WorkStudioSourceSummaryV1[] = [];
    const nonSpreadsheetFiles: {
      readonly displayName: string;
      readonly fileId: string;
      readonly mediaType: string;
    }[] = [];
    const loadedSourceBytes = new Map<string, WorkStudioFileBytesV1>();

    for (const file of files) {
      const format = tabularFormatOf(file);
      if (format) {
        const read = this.#adapter.readFileBytes(projectId, file.fileId);
        if (read) {
          loadedSourceBytes.set(file.fileId, read);
          sources.push({
            contentHash: read.sha256,
            displayName: read.displayName,
            fileId: read.fileId,
            format,
            mediaType: read.mediaType,
          });
          continue;
        }
      }
      nonSpreadsheetFiles.push({
        displayName: file.displayName,
        fileId: file.fileId,
        mediaType: file.mediaType,
      });
    }

    if (files.length === 0 && artifacts.length === 0) {
      return {
        currentRevision: 1,
        dependencies: [],
        editableControls: [],
        empty: true,
        hasSpreadsheet: false,
        metrics: [],
        nonSpreadsheetFiles: [],
        projectId,
        projectName,
        publishedRevision: 1,
        revisions: [],
        schemaVersion: WORK_STUDIO_SCHEMA_VERSION,
        sheets: [],
        sourceModifiedExternally: false,
        sources: [],
        xmlPreview: "",
      };
    }

    if (sources.length === 0) {
      const dependencies: WorkStudioDependencyNodeV1[] = [
        ...nonSpreadsheetFiles.map((f) => ({
          fileId: f.fileId,
          format: f.mediaType,
          id: `file:${f.fileId}`,
          kind: "source" as const,
          label: f.displayName,
          revisionId: 1,
          stale: false,
        })),
        ...artifacts.map((art) => ({
          artifactId: art.artifactId,
          format: art.format,
          id: `artifact:${art.artifactId}`,
          kind: "deliverable" as const,
          label: art.title,
          revisionId: 1,
          stale: false,
        })),
      ];
      return {
        currentRevision: 1,
        dependencies,
        editableControls: [],
        empty: false,
        hasSpreadsheet: false,
        metrics: [],
        nonSpreadsheetFiles,
        projectId,
        projectName,
        publishedRevision: 1,
        revisions: persisted.revisions,
        schemaVersion: WORK_STUDIO_SCHEMA_VERSION,
        sheets: [],
        sourceModifiedExternally: false,
        sources: [],
        xmlPreview: "",
      };
    }

    const selectedSource =
      (input.sourceFileId
        ? sources.find((s) => s.fileId === input.sourceFileId)
        : undefined) ??
      (persisted.selectedSourceFileId
        ? sources.find((s) => s.fileId === persisted.selectedSourceFileId)
        : undefined) ??
      sources[0]!;

    const rawBytes = loadedSourceBytes.get(selectedSource.fileId)!;
    const prevHash = persisted.knownSourceHashes[selectedSource.fileId];
    const sourceModifiedExternally =
      Boolean(prevHash) && prevHash !== selectedSource.contentHash;
    const conflictMessage = sourceModifiedExternally
      ? `${selectedSource.displayName} was modified externally after your last Work Studio revision. Reload from source or overwrite explicitly.`
      : undefined;

    if (!prevHash) {
      persisted = {
        ...persisted,
        knownSourceHashes: {
          ...persisted.knownSourceHashes,
          [selectedSource.fileId]: selectedSource.contentHash,
        },
        selectedSourceFileId: selectedSource.fileId,
      };
      this.#savePersisted(projectId, persisted);
    } else if (
      input.sourceFileId &&
      persisted.selectedSourceFileId !== selectedSource.fileId
    ) {
      persisted = {
        ...persisted,
        selectedSourceFileId: selectedSource.fileId,
      };
      this.#savePersisted(projectId, persisted);
    }

    const writer = await import("@teyrin/office-writer");
    const baseWorkbook = await this.#parseTabularFile({
      bytes: rawBytes.bytes,
      displayName: selectedSource.displayName,
      format: selectedSource.format,
    });
    const fileEdits = persisted.editsByFile[selectedSource.fileId] ?? {};
    const recalculated = writer.recalculateWorkbookDataV1(
      baseWorkbook,
      fileEdits,
    );

    const requestedSheetName =
      input.sheetName ?? persisted.selectedSheetByFile[selectedSource.fileId];
    const activeSheet =
      (requestedSheetName
        ? recalculated.sheets.find((s) => s.name === requestedSheetName)
        : undefined) ?? recalculated.sheets[0];

    if (
      activeSheet &&
      input.sheetName &&
      persisted.selectedSheetByFile[selectedSource.fileId] !== activeSheet.name
    ) {
      persisted = {
        ...persisted,
        selectedSheetByFile: {
          ...persisted.selectedSheetByFile,
          [selectedSource.fileId]: activeSheet.name,
        },
      };
      this.#savePersisted(projectId, persisted);
    }

    const currentRevision = 1 + persisted.revisions.length;
    const metrics = activeSheet ? buildMetrics(activeSheet, recalculated) : [];
    const chart = activeSheet ? buildChartData(activeSheet) : undefined;
    const editableControls = activeSheet
      ? buildEditableControls(activeSheet)
      : [];
    const xmlPreview = activeSheet
      ? buildDynamicXmlExport({
          metrics,
          projectName,
          revision: currentRevision,
          sheet: activeSheet,
          sourceName: selectedSource.displayName,
        })
      : "";

    const compare = this.computeCompare(
      persisted,
      metrics,
      baseWorkbook,
      recalculated,
      selectedSource.fileId,
      activeSheet?.name,
    );

    const deliverableMap = new Map(
      persisted.deliverables.map((d) => [d.artifactId, d]),
    );
    const dependencies: WorkStudioDependencyNodeV1[] = [
      ...sources.map((s) => ({
        fileId: s.fileId,
        format: s.format,
        id: `source:${s.fileId}`,
        kind: "source" as const,
        label: s.displayName,
        revisionId: currentRevision,
        sourceHash: s.contentHash,
        stale: false,
      })),
      ...artifacts.map((art) => {
        const link = deliverableMap.get(art.artifactId);
        const linkRev = link?.revisionId ?? 1;
        const stale =
          sourceModifiedExternally ||
          linkRev < currentRevision ||
          (link?.sourceFileId === selectedSource.fileId &&
            link.sourceHash !== selectedSource.contentHash);
        return {
          artifactId: art.artifactId,
          format: art.format,
          id: `artifact:${art.artifactId}`,
          kind: "deliverable" as const,
          label: art.title,
          revisionId: linkRev,
          ...(link?.sourceHash ? { sourceHash: link.sourceHash } : {}),
          stale,
        };
      }),
    ];

    return {
      ...(chart ? { chart } : {}),
      ...(compare ? { compare } : {}),
      ...(conflictMessage ? { conflictMessage } : {}),
      currentRevision,
      dependencies,
      editableControls,
      empty: false,
      hasSpreadsheet: true,
      ...(persisted.lastExportErrors &&
      Object.keys(persisted.lastExportErrors).length > 0
        ? { lastExportErrors: persisted.lastExportErrors }
        : {}),
      metrics,
      nonSpreadsheetFiles,
      projectId,
      projectName,
      publishedRevision: persisted.publishedRevision,
      redoAvailable: (persisted.redoStack?.length ?? 0) > 0,
      revisions: persisted.revisions,
      schemaVersion: WORK_STUDIO_SCHEMA_VERSION,
      ...(activeSheet ? { selectedSheetName: activeSheet.name } : {}),
      selectedSourceFileId: selectedSource.fileId,
      sheets: recalculated.sheets,
      sourceModifiedExternally,
      sources,
      xmlPreview,
    };
  }

  private computeCompare(
    persisted: PersistedWorkStudioStateV1,
    currentMetrics: readonly WorkStudioMetricV1[],
    baseWorkbook: ParsedWorkbookDataV1,
    currentWorkbook: ParsedWorkbookDataV1,
    sourceFileId: string,
    activeSheetName?: string,
  ): WorkStudioCompareDiffV1 | undefined {
    const fileEdits = persisted.editsByFile[sourceFileId] ?? {};
    const cellDiffs: WorkStudioCellDiffV1[] = [];
    for (const [sheetName, edits] of Object.entries(fileEdits)) {
      const baseSheet = baseWorkbook.sheets.find((s) => s.name === sheetName);
      const currSheet = currentWorkbook.sheets.find(
        (s) => s.name === sheetName,
      );
      if (!baseSheet || !currSheet) continue;
      for (const cellRef of Object.keys(edits)) {
        const baseCell = baseSheet.rows.flat().find((c) => c.ref === cellRef);
        const currCell = currSheet.rows.flat().find((c) => c.ref === cellRef);
        const prev = baseCell?.computed ?? null;
        const next = currCell?.computed ?? null;
        if (prev === next) continue;
        const profile = currSheet.columns[(currCell?.col ?? 1) - 1];
        cellDiffs.push({
          cellRef,
          label: profile?.name ?? cellRef,
          nextValue: typeof next === "boolean" ? String(next) : next,
          previousValue: typeof prev === "boolean" ? String(prev) : prev,
          sheetName,
        });
      }
    }
    const baseSheetForMetrics =
      (activeSheetName
        ? baseWorkbook.sheets.find((s) => s.name === activeSheetName)
        : undefined) ?? baseWorkbook.sheets[0];
    const baseMetrics = baseSheetForMetrics
      ? buildMetrics(baseSheetForMetrics, baseWorkbook)
      : [];
    const metricDiffs = currentMetrics.flatMap((curr) => {
      const prev = baseMetrics.find((m) => m.id === curr.id);
      if (!prev || prev.formattedValue === curr.formattedValue) return [];
      const numericDelta =
        prev.numericValue !== undefined && curr.numericValue !== undefined
          ? Number((curr.numericValue - prev.numericValue).toFixed(4))
          : undefined;
      return [
        {
          fromFormatted: prev.formattedValue,
          label: curr.label,
          ...(numericDelta !== undefined ? { numericDelta } : {}),
          toFormatted: curr.formattedValue,
        },
      ];
    });
    if (cellDiffs.length === 0 && metricDiffs.length === 0) return undefined;
    return {
      cellDiffs,
      fromRevision: 1,
      metricDiffs,
      toRevision: 1 + persisted.revisions.length,
    };
  }

  public async applyEdits(input: {
    readonly createEditedCopy?: boolean;
    readonly edits: readonly {
      readonly cellRef: string;
      readonly sheetName: string;
      readonly value: number | string | null;
    }[];
    readonly forceOverwriteExternalChange?: boolean;
    readonly note?: string;
    readonly projectId: string;
    readonly projectName?: string;
    readonly replaceOriginal?: boolean;
    readonly sourceFileId: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    if (input.edits.length === 0) {
      return this.loadProject({
        projectId,
        ...(input.projectName ? { projectName: input.projectName } : {}),
        sourceFileId: input.sourceFileId,
      });
    }
    const persisted = this.#loadPersisted(projectId);
    const currentFile = this.#adapter.readFileBytes(
      projectId,
      input.sourceFileId,
    );
    if (!currentFile) {
      throw new Error("Selected source file is no longer in this project.");
    }
    const prevHash = persisted.knownSourceHashes[input.sourceFileId];
    if (
      prevHash &&
      prevHash !== currentFile.sha256 &&
      !input.forceOverwriteExternalChange
    ) {
      throw new WorkStudioConflictError(
        `${currentFile.displayName} was modified externally after your last revision. Reload from source before applying edits.`,
      );
    }

    const format = tabularFormatOf(currentFile);
    if (!format) {
      throw new Error("Selected source file is not a tabular spreadsheet.");
    }
    const writer = await import("@teyrin/office-writer");
    const baseWorkbook = await this.#parseTabularFile({
      bytes: currentFile.bytes,
      displayName: currentFile.displayName,
      format,
    });

    const existingFileEdits = persisted.editsByFile[input.sourceFileId] ?? {};
    const beforeWorkbook = writer.recalculateWorkbookDataV1(
      baseWorkbook,
      existingFileEdits,
    );

    const nextFileEdits: Record<
      string,
      Record<string, number | string | null>
    > = {};
    for (const [sheetName, map] of Object.entries(existingFileEdits)) {
      nextFileEdits[sheetName] = { ...map };
    }

    const cellDiffs: WorkStudioCellDiffV1[] = [];
    for (const edit of input.edits) {
      const sheetEdits =
        nextFileEdits[edit.sheetName] ?? (nextFileEdits[edit.sheetName] = {});
      const prevCell = beforeWorkbook.sheets
        .find((s) => s.name === edit.sheetName)
        ?.rows.flat()
        .find((c) => c.ref === edit.cellRef);
      const prevVal = prevCell?.raw ?? null;
      sheetEdits[edit.cellRef] = edit.value;
      const profile = beforeWorkbook.sheets.find(
        (s) => s.name === edit.sheetName,
      )?.columns[(prevCell?.col ?? 1) - 1];
      cellDiffs.push({
        cellRef: edit.cellRef,
        label: profile?.name ?? edit.cellRef,
        nextValue: edit.value,
        previousValue: typeof prevVal === "boolean" ? String(prevVal) : prevVal,
        sheetName: edit.sheetName,
      });
    }

    const afterWorkbook = writer.recalculateWorkbookDataV1(
      baseWorkbook,
      nextFileEdits,
    );
    const activeSheetName = input.edits[0]!.sheetName;
    const activeSheet =
      afterWorkbook.sheets.find((s) => s.name === activeSheetName) ??
      afterWorkbook.sheets[0]!;
    const metrics = buildMetrics(activeSheet, afterWorkbook);
    const nextRevisionNumber = 2 + persisted.revisions.length;
    const xmlPreview = buildDynamicXmlExport({
      metrics,
      projectName: input.projectName || "Project",
      revision: nextRevisionNumber,
      sheet: activeSheet,
      sourceName: currentFile.displayName,
    });

    let effectiveHash = currentFile.sha256;
    if (
      input.createEditedCopy &&
      format === "xlsx" &&
      this.#adapter.writeEditedWorkbook
    ) {
      const groupedBySheet = new Map<
        string,
        { readonly ref: string; readonly value: number | string | null }[]
      >();
      for (const edit of input.edits) {
        const list = groupedBySheet.get(edit.sheetName) ?? [];
        list.push({ ref: edit.cellRef, value: edit.value });
        groupedBySheet.set(edit.sheetName, list);
      }
      const ops = [...groupedBySheet.entries()].map(([sheet, cells]) => ({
        cells,
        op: "set_cells" as const,
        sheet,
      }));
      const edited = writer.editOfficeFile(currentFile.bytes, "xlsx", ops);
      const written = await this.#adapter.writeEditedWorkbook({
        bytes: edited.bytes,
        displayName: currentFile.displayName,
        fileId: currentFile.fileId,
        projectId,
        replaceOriginal: Boolean(input.replaceOriginal),
      });
      if (written && input.replaceOriginal) {
        effectiveHash = written.sha256;
      }
    }

    const revisionRecord: WorkStudioRevisionV1 = {
      createdAt: this.#now(),
      edits: cellDiffs,
      metrics,
      ...(input.note ? { note: input.note } : {}),
      revision: nextRevisionNumber,
      sheetName: activeSheet.name,
      sourceFileId: input.sourceFileId,
      sourceHash: effectiveHash,
      xmlPreview,
    };

    const nextPersisted: PersistedWorkStudioStateV1 = {
      ...persisted,
      editsByFile: {
        ...persisted.editsByFile,
        [input.sourceFileId]: nextFileEdits,
      },
      knownSourceHashes: {
        ...persisted.knownSourceHashes,
        [input.sourceFileId]: effectiveHash,
      },
      redoStack: [],
      revisions: [...persisted.revisions, revisionRecord],
      selectedSheetByFile: {
        ...persisted.selectedSheetByFile,
        [input.sourceFileId]: activeSheet.name,
      },
      selectedSourceFileId: input.sourceFileId,
    };
    this.#savePersisted(projectId, nextPersisted);

    return this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      sheetName: activeSheet.name,
      sourceFileId: input.sourceFileId,
    });
  }

  public async undoRevision(input: {
    readonly projectId: string;
    readonly projectName?: string;
    readonly sourceFileId?: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    const persisted = this.#loadPersisted(projectId);
    if (persisted.revisions.length === 0) {
      return this.loadProject({
        projectId,
        ...(input.projectName ? { projectName: input.projectName } : {}),
        ...(input.sourceFileId ? { sourceFileId: input.sourceFileId } : {}),
      });
    }
    let undoIndex = persisted.revisions.length - 1;
    if (input.sourceFileId) {
      undoIndex = -1;
      for (let i = persisted.revisions.length - 1; i >= 0; i -= 1) {
        if (persisted.revisions[i]!.sourceFileId === input.sourceFileId) {
          undoIndex = i;
          break;
        }
      }
      if (undoIndex === -1) {
        return this.loadProject({
          projectId,
          ...(input.projectName ? { projectName: input.projectName } : {}),
          sourceFileId: input.sourceFileId,
        });
      }
    }
    const last = persisted.revisions[undoIndex]!;
    const remaining = [
      ...persisted.revisions.slice(0, undoIndex),
      ...persisted.revisions.slice(undoIndex + 1),
    ];

    // Rebuild editsByFile cleanly from remaining revisions
    const rebuiltEdits: Record<
      string,
      Record<string, Record<string, number | string | null>>
    > = {};
    for (const rev of remaining) {
      const fileMap =
        rebuiltEdits[rev.sourceFileId] ?? (rebuiltEdits[rev.sourceFileId] = {});
      for (const diff of rev.edits) {
        const sheetMap =
          fileMap[diff.sheetName] ?? (fileMap[diff.sheetName] = {});
        sheetMap[diff.cellRef] = diff.nextValue;
      }
    }

    const nextRedo = [...(persisted.redoStack ?? []), last].slice(-50);
    const nextPersisted: PersistedWorkStudioStateV1 = {
      ...persisted,
      editsByFile: rebuiltEdits,
      publishedRevision: Math.min(
        persisted.publishedRevision,
        1 + remaining.length,
      ),
      redoStack: nextRedo,
      revisions: remaining,
    };
    this.#savePersisted(projectId, nextPersisted);

    return this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      sheetName: last.sheetName,
      sourceFileId: input.sourceFileId ?? last.sourceFileId,
    });
  }

  public async redoRevision(input: {
    readonly projectId: string;
    readonly projectName?: string;
    readonly sourceFileId?: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    const persisted = this.#loadPersisted(projectId);
    const stack = persisted.redoStack ?? [];
    if (stack.length === 0) {
      return this.loadProject({
        projectId,
        ...(input.projectName ? { projectName: input.projectName } : {}),
        ...(input.sourceFileId ? { sourceFileId: input.sourceFileId } : {}),
      });
    }
    let redoIndex = stack.length - 1;
    if (input.sourceFileId) {
      redoIndex = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.sourceFileId === input.sourceFileId) {
          redoIndex = i;
          break;
        }
      }
      if (redoIndex === -1) {
        return this.loadProject({
          projectId,
          ...(input.projectName ? { projectName: input.projectName } : {}),
          sourceFileId: input.sourceFileId,
        });
      }
    }
    const restored = stack[redoIndex]!;
    const remainingStack = [
      ...stack.slice(0, redoIndex),
      ...stack.slice(redoIndex + 1),
    ];
    const nextRevisions = [...persisted.revisions, restored];
    const rebuiltEdits: Record<
      string,
      Record<string, Record<string, number | string | null>>
    > = {};
    for (const rev of nextRevisions) {
      const fileMap =
        rebuiltEdits[rev.sourceFileId] ?? (rebuiltEdits[rev.sourceFileId] = {});
      for (const diff of rev.edits) {
        const sheetMap =
          fileMap[diff.sheetName] ?? (fileMap[diff.sheetName] = {});
        sheetMap[diff.cellRef] = diff.nextValue;
      }
    }
    const nextPersisted: PersistedWorkStudioStateV1 = {
      ...persisted,
      editsByFile: rebuiltEdits,
      redoStack: remainingStack,
      revisions: nextRevisions,
      selectedSheetByFile: {
        ...persisted.selectedSheetByFile,
        [restored.sourceFileId]: restored.sheetName,
      },
      selectedSourceFileId: restored.sourceFileId,
    };
    this.#savePersisted(projectId, nextPersisted);
    return this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      sheetName: restored.sheetName,
      sourceFileId: input.sourceFileId ?? restored.sourceFileId,
    });
  }

  public async reloadFromSource(input: {
    readonly projectId: string;
    readonly projectName?: string;
    readonly sourceFileId: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    const persisted = this.#loadPersisted(projectId);
    const read = this.#adapter.readFileBytes(projectId, input.sourceFileId);
    if (!read) {
      throw new Error("Source file is no longer in this project.");
    }
    const nextEdits = { ...persisted.editsByFile };
    delete nextEdits[input.sourceFileId];
    const nextPersisted: PersistedWorkStudioStateV1 = {
      ...persisted,
      editsByFile: nextEdits,
      knownSourceHashes: {
        ...persisted.knownSourceHashes,
        [input.sourceFileId]: read.sha256,
      },
      redoStack: [],
      revisions: persisted.revisions.filter(
        (r) => r.sourceFileId !== input.sourceFileId,
      ),
      selectedSourceFileId: input.sourceFileId,
    };
    this.#savePersisted(projectId, nextPersisted);
    return this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      sourceFileId: input.sourceFileId,
    });
  }

  public async regenerateDeliverables(input: {
    readonly formats?: readonly ("docx" | "pdf" | "pptx" | "xlsx" | "xml")[];
    readonly projectId: string;
    readonly projectName?: string;
    readonly sourceFileId?: string;
  }): Promise<WorkStudioProjectStateV1> {
    const projectId = input.projectId || "general";
    const current = await this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      ...(input.sourceFileId ? { sourceFileId: input.sourceFileId } : {}),
    });
    if (!current.hasSpreadsheet || !current.selectedSourceFileId) {
      return current;
    }
    const source = current.sources.find(
      (s) => s.fileId === current.selectedSourceFileId,
    );
    const activeSheet =
      current.sheets.find((s) => s.name === current.selectedSheetName) ??
      current.sheets[0];
    if (!source || !activeSheet || !this.#adapter.createDeliverable) {
      return current;
    }

    const formats = input.formats?.length
      ? input.formats
      : (["pdf", "xml"] as const);
    const tableColumns = activeSheet.columns.map((c) => c.name);
    const tableRows = activeSheet.rows
      .slice(1, 30)
      .map((row) => row.map((cell) => formatCellValue(cell)));
    const blocks: DocumentBlockV1[] = [
      {
        items: current.metrics.map((m) => ({
          label: m.label,
          sourceRef: m.sourceRef,
          ...(m.unit ? { unit: m.unit } : {}),
          value: m.formattedValue,
        })),
        type: "metrics",
      },
      {
        level: 1,
        text: `${activeSheet.name} data summary`,
        type: "heading",
      },
      {
        columns: tableColumns,
        rows: tableRows,
        type: "table",
      },
      ...(current.chart && current.chart.series.length > 0
        ? [
            {
              chart: {
                categories: current.chart.categories,
                series: current.chart.series.map((s) => ({
                  name: s.name,
                  values: s.values.map((v) => v ?? 0),
                })),
                title: current.chart.title,
                type: "bar" as const,
              },
              sourceRef: `${source.displayName} (${activeSheet.name})`,
              title: current.chart.title,
              type: "figure" as const,
            } satisfies DocumentBlockV1,
          ]
        : []),
      {
        items: [
          {
            label: source.displayName,
            reference: `${activeSheet.name} · revision ${current.currentRevision}`,
            revision: `rev-${current.currentRevision}`,
          },
        ],
        type: "sources",
      },
    ];

    const plan: DocumentPlanV1 = {
      blocks,
      kind: "document",
      revisionId: `rev-${current.currentRevision}`,
      subtitle: `${current.projectName} · ${source.displayName} (rev ${current.currentRevision})`,
      template: "decision_brief",
      title: `${current.projectName} — ${activeSheet.name} Summary`,
    };

    const persisted = this.#loadPersisted(projectId);
    const updatedLinks = [...persisted.deliverables];
    const supersededIds = new Set(persisted.supersededArtifactIds ?? []);
    const currentProjectArtifacts =
      this.#adapter.listProjectArtifacts(projectId);

    const nextExportErrors: Record<string, string> = {
      ...(persisted.lastExportErrors ?? {}),
    };
    let allSucceeded = true;

    for (const fmt of formats) {
      let created: WorkStudioGeneratedDeliverableV1 | undefined;
      try {
        created = await this.#adapter.createDeliverable({
          format: fmt,
          plan,
          projectId,
          title: `${current.projectName} ${activeSheet.name}`,
          ...(fmt === "xml" ? { xmlContent: current.xmlPreview } : {}),
        });
      } catch (error) {
        allSucceeded = false;
        nextExportErrors[fmt] =
          error instanceof Error ? error.message : String(error);
        continue;
      }
      if (!created) {
        allSucceeded = false;
        nextExportErrors[fmt] =
          `Export for ${fmt.toUpperCase()} returned no artifact; prior output kept and marked stale.`;
        continue;
      }
      delete nextExportErrors[fmt];
      for (const existingArt of currentProjectArtifacts) {
        if (
          existingArt.format.toLowerCase() === created.format.toLowerCase() &&
          existingArt.artifactId !== created.artifactId
        ) {
          supersededIds.add(existingArt.artifactId);
        }
      }
      const link: PersistedDeliverableLinkV1 = {
        artifactId: created.artifactId,
        format: created.format,
        revisionId: current.currentRevision,
        sourceFileId: source.fileId,
        sourceHash: source.contentHash,
        title: created.title,
      };
      const existingIdx = updatedLinks.findIndex(
        (d) => d.format === link.format && d.sourceFileId === link.sourceFileId,
      );
      if (existingIdx >= 0) {
        const oldLink = updatedLinks[existingIdx]!;
        if (oldLink.artifactId !== link.artifactId) {
          supersededIds.add(oldLink.artifactId);
        }
        updatedLinks[existingIdx] = link;
      } else {
        updatedLinks.push(link);
      }
    }

    const nextPersisted: PersistedWorkStudioStateV1 = {
      ...persisted,
      deliverables: updatedLinks,
      knownSourceHashes: {
        ...persisted.knownSourceHashes,
        [source.fileId]: source.contentHash,
      },
      lastExportErrors: nextExportErrors,
      publishedRevision: allSucceeded
        ? current.currentRevision
        : persisted.publishedRevision,
      supersededArtifactIds: [...supersededIds],
    };
    this.#savePersisted(projectId, nextPersisted);

    return this.loadProject({
      projectId,
      ...(input.projectName ? { projectName: input.projectName } : {}),
      sheetName: activeSheet.name,
      sourceFileId: source.fileId,
    });
  }
}

export function sha256OfBytes(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}
