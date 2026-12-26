import { useCallback, useEffect, useMemo, useRef, useState } from "react";

interface WorkStudioPanelProps {
  readonly artifacts?: readonly DesktopArtifactView[];
  readonly files?: readonly WorkspaceFileSummaryView[];
  readonly onOpenArtifact?: (artifact: DesktopArtifactView) => void;
  readonly projectId?: string;
  readonly projectName?: string;
  readonly initialSourceFileId?: string;
}

type WorkStudioTab = "overview" | "table" | "xml" | "sources";

const WORK_STUDIO_VIEW_STATE_PREFIX = "teyrin.workStudio.viewState.v1.";
const WORK_STUDIO_DRAFTS_PREFIX = "teyrin.workStudio.drafts.v1.";

function readWorkStudioDrafts(
  projectId: string,
): Record<string, Readonly<Record<string, number>>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(
      `${WORK_STUDIO_DRAFTS_PREFIX}${projectId}`,
    );
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, Readonly<Record<string, number>>> = {};
    for (const [sheetKey, cells] of Object.entries(parsed)) {
      if (!cells || typeof cells !== "object") continue;
      const cleanCells: Record<string, number> = {};
      for (const [cellRef, val] of Object.entries(
        cells as Record<string, unknown>,
      )) {
        if (typeof val === "number" && Number.isFinite(val)) {
          cleanCells[cellRef] = val;
        }
      }
      if (Object.keys(cleanCells).length > 0) {
        out[sheetKey] = cleanCells;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writeWorkStudioDrafts(
  projectId: string,
  drafts: Readonly<Record<string, Readonly<Record<string, number>>>>,
): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Object.entries(drafts).filter(
      ([, cells]) => Object.keys(cells).length > 0,
    );
    window.localStorage.setItem(
      `${WORK_STUDIO_DRAFTS_PREFIX}${projectId}`,
      JSON.stringify(Object.fromEntries(entries)),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

interface WorkStudioPersistedViewStateV1 {
  readonly activeTab: WorkStudioTab;
  readonly compareOpen: boolean;
  readonly schemaVersion: 1;
  readonly selectedCellRef: string | null;
  readonly tableFilter: string;
  readonly tableSort: { readonly column: number; readonly dir: 1 | -1 } | null;
  readonly xmlMode: "tree" | "source";
}

function isValidWorkStudioTab(value: unknown): value is WorkStudioTab {
  return (
    value === "overview" ||
    value === "table" ||
    value === "xml" ||
    value === "sources"
  );
}

function readWorkStudioViewState(
  projectId: string,
): Partial<WorkStudioPersistedViewStateV1> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(
      `${WORK_STUDIO_VIEW_STATE_PREFIX}${projectId}`,
    );
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || parsed["schemaVersion"] !== 1) return {};
    const rawSort = parsed["tableSort"] as Record<string, unknown> | null;
    const tableSort =
      rawSort &&
      typeof rawSort["column"] === "number" &&
      Number.isInteger(rawSort["column"]) &&
      rawSort["column"] >= 0 &&
      (rawSort["dir"] === 1 || rawSort["dir"] === -1)
        ? {
            column: rawSort["column"] as number,
            dir: rawSort["dir"] as 1 | -1,
          }
        : null;
    return {
      ...(isValidWorkStudioTab(parsed["activeTab"])
        ? { activeTab: parsed["activeTab"] }
        : {}),
      ...(typeof parsed["compareOpen"] === "boolean"
        ? { compareOpen: parsed["compareOpen"] }
        : {}),
      selectedCellRef:
        typeof parsed["selectedCellRef"] === "string"
          ? parsed["selectedCellRef"]
          : null,
      tableFilter:
        typeof parsed["tableFilter"] === "string" ? parsed["tableFilter"] : "",
      tableSort,
      xmlMode: parsed["xmlMode"] === "tree" ? "tree" : "source",
    };
  } catch {
    return {};
  }
}

function writeWorkStudioViewState(
  projectId: string,
  state: WorkStudioPersistedViewStateV1,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      `${WORK_STUDIO_VIEW_STATE_PREFIX}${projectId}`,
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

const SERIES_COLORS = [
  "var(--teyrin-accent)",
  "var(--teyrin-success)",
  "var(--teyrin-warning)",
  "var(--teyrin-important-callout)",
] as const;

interface ParsedXmlTreeNode {
  readonly attrs: readonly { readonly name: string; readonly value: string }[];
  readonly children: readonly ParsedXmlTreeNode[];
  readonly id: string;
  readonly tag: string;
  readonly text: string;
}

function parseXmlTreeSafe(xml: string): ParsedXmlTreeNode | null {
  if (!xml.trim() || typeof DOMParser === "undefined") return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (
      doc.getElementsByTagName("parsererror").length > 0 ||
      !doc.documentElement
    ) {
      return null;
    }
    let counter = 0;
    const visit = (el: Element): ParsedXmlTreeNode => {
      counter += 1;
      const attrs = Array.from(el.attributes, (a) => ({
        name: a.name,
        value: a.value,
      }));
      const children = Array.from(el.children, (child) => visit(child));
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === Node.TEXT_NODE)
        .map((n) => n.textContent ?? "")
        .join("")
        .trim();
      return {
        attrs,
        children,
        id: `xml-node-${counter}`,
        tag: el.tagName,
        text: directText,
      };
    };
    return visit(doc.documentElement);
  } catch {
    return null;
  }
}

function XmlTreeBranch({
  isRoot = false,
  node,
}: {
  readonly isRoot?: boolean;
  readonly node: ParsedXmlTreeNode;
}) {
  const attrSummary = node.attrs.map((a) => `${a.name}="${a.value}"`).join(" ");
  if (node.children.length === 0) {
    return (
      <div
        className={
          isRoot
            ? "work-studio__xml-node work-studio__xml-node--root"
            : "work-studio__xml-node"
        }
      >
        <span className="work-studio__xml-tag">&lt;{node.tag}&gt;</span>
        {attrSummary && (
          <span className="work-studio__xml-attr">{attrSummary}</span>
        )}
        {node.text && (
          <span className="work-studio__xml-text">{node.text}</span>
        )}
      </div>
    );
  }
  return (
    <details
      className={
        isRoot
          ? "work-studio__xml-node work-studio__xml-node--root"
          : "work-studio__xml-node"
      }
      open
    >
      <summary>
        <span className="work-studio__xml-tag">&lt;{node.tag}&gt;</span>
        {attrSummary && (
          <span className="work-studio__xml-attr">{attrSummary}</span>
        )}
      </summary>
      {node.text && <span className="work-studio__xml-text">{node.text}</span>}
      {node.children.map((child) => (
        <XmlTreeBranch key={child.id} node={child} />
      ))}
    </details>
  );
}

function extractCellRefFromSourceRef(sourceRef: string): string | null {
  const afterBang = sourceRef.includes("!")
    ? sourceRef.slice(sourceRef.lastIndexOf("!") + 1)
    : sourceRef;
  const cleaned = afterBang.replaceAll("$", "").trim().toUpperCase();
  return /^[A-Z]{1,3}\d{1,6}$/u.test(cleaned) ? cleaned : null;
}

function neutraliseSheetCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const raw = String(value);
  const safe = /^[=+\-@\t\r]/u.test(raw) ? `'${raw}` : raw;
  return /[",\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

function formatSheetRowsAsCsv(
  columns: readonly { readonly name: string }[],
  rows: readonly (readonly {
    readonly computed?: string | number | boolean | null;
    readonly missing?: boolean;
    readonly raw?: string | number | boolean | null;
  }[])[],
): string {
  const header = columns.map((col) => col.name);
  const body = rows.map((row) =>
    row.map((cell) => (cell.missing ? "" : (cell.computed ?? cell.raw ?? ""))),
  );
  return [header, ...body]
    .map((line) => line.map((v) => neutraliseSheetCsvCell(v)).join(","))
    .join("\r\n");
}

function formatControlNumber(
  value: number,
  currency?: string,
  unit?: string,
): string {
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString(undefined, {
    maximumFractionDigits: Number.isInteger(abs) && !currency ? 0 : 2,
    minimumFractionDigits: currency ? 2 : 0,
  });
  const sign = value < 0 ? "-" : "";
  if (currency) return `${sign}${currency}${formatted}`;
  if (unit === "%") return `${sign}${formatted}%`;
  return unit ? `${sign}${formatted} ${unit}` : `${sign}${formatted}`;
}

const EMPTY_ARTIFACTS: readonly DesktopArtifactView[] = [];
const EMPTY_FILES: readonly WorkspaceFileSummaryView[] = [];

export function WorkStudioPanel({
  artifacts = EMPTY_ARTIFACTS,
  files = EMPTY_FILES,
  initialSourceFileId,
  onOpenArtifact,
  projectId = "general",
  projectName = "Project",
}: WorkStudioPanelProps) {
  const [studioState, setStudioState] =
    useState<WorkStudioProjectStateView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [draftsBySheet, setDraftsBySheet] = useState<
    Readonly<Record<string, Readonly<Record<string, number>>>>
  >(() => readWorkStudioDrafts(projectId));
  const [activeTab, setActiveTab] = useState<WorkStudioTab>("overview");
  const [compareOpen, setCompareOpen] = useState(false);
  const [createCopyOnApply, setCreateCopyOnApply] = useState(false);
  const [tableFilter, setTableFilter] = useState("");
  const [visibleRowLimit, setVisibleRowLimit] = useState(200);
  const [tableSort, setTableSort] = useState<{
    readonly column: number;
    readonly dir: 1 | -1;
  } | null>(null);
  const [selectedCellRef, setSelectedCellRef] = useState<string | null>(null);
  const [xmlMode, setXmlMode] = useState<"tree" | "source">("source");
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [copiedXml, setCopiedXml] = useState(false);
  const hydratedProjectRef = useRef<string | null>(null);

  const filesSignature = useMemo(
    () => files.map((f) => `${f.fileId}:${f.displayName}`).join("|"),
    [files],
  );
  const artifactsSignature = useMemo(
    () => artifacts.map((a) => `${a.artifactId}:${a.title}`).join("|"),
    [artifacts],
  );

  const loadStudio = useCallback(
    async (opts?: {
      readonly sourceFileId?: string;
      readonly sheetName?: string;
    }) => {
      const api = window.teyrin?.workStudio;
      if (!api) {
        setStudioState({
          currentRevision: 1,
          dependencies: artifacts.map((art) => ({
            artifactId: art.artifactId,
            format: art.format,
            id: `artifact:${art.artifactId}`,
            kind: "deliverable",
            label: art.title,
            revisionId: 1,
            stale: false,
          })),
          editableControls: [],
          empty: files.length === 0 && artifacts.length === 0,
          hasSpreadsheet: false,
          metrics: [],
          nonSpreadsheetFiles: files.map((f) => ({
            displayName: f.displayName,
            fileId: f.fileId,
            mediaType: f.mediaType,
          })),
          projectId,
          projectName,
          publishedRevision: 1,
          revisions: [],
          schemaVersion: 1,
          sourceModifiedExternally: false,
          sources: [],
          sheets: [],
          xmlPreview: "",
        });
        setLoading(false);
        return;
      }

      setLoading(true);
      setErrorMessage(null);
      try {
        const next = await api.load({
          projectId,
          projectName,
          ...(opts?.sheetName ? { sheetName: opts.sheetName } : {}),
          ...(opts?.sourceFileId ? { sourceFileId: opts.sourceFileId } : {}),
        });
        setStudioState(next);
      } catch (err) {
        setErrorMessage(
          err instanceof Error
            ? err.message
            : "Could not load Work Studio data.",
        );
      } finally {
        setLoading(false);
      }
    },
    [artifacts, files, projectId, projectName],
  );

  useEffect(() => {
    const saved = readWorkStudioViewState(projectId);
    setActiveTab(saved.activeTab ?? "overview");
    setCompareOpen(saved.compareOpen ?? false);
    setStatusMessage(null);
    setDraftsBySheet(readWorkStudioDrafts(projectId));
    setTableFilter(saved.tableFilter ?? "");
    setTableSort(saved.tableSort ?? null);
    setSelectedCellRef(saved.selectedCellRef ?? null);
    setXmlMode(saved.xmlMode ?? "source");
    hydratedProjectRef.current = projectId;
    void loadStudio(
      initialSourceFileId ? { sourceFileId: initialSourceFileId } : undefined,
    );
  }, [
    projectId,
    filesSignature,
    artifactsSignature,
    initialSourceFileId,
    loadStudio,
  ]);

  useEffect(() => {
    if (hydratedProjectRef.current !== projectId) return;
    writeWorkStudioDrafts(projectId, draftsBySheet);
  }, [projectId, draftsBySheet]);

  useEffect(() => {
    if (hydratedProjectRef.current !== projectId) return;
    writeWorkStudioViewState(projectId, {
      activeTab,
      compareOpen,
      schemaVersion: 1,
      selectedCellRef,
      tableFilter,
      tableSort,
      xmlMode,
    });
  }, [
    projectId,
    activeTab,
    compareOpen,
    selectedCellRef,
    tableFilter,
    tableSort,
    xmlMode,
  ]);

  const activeSheet = useMemo(
    () =>
      studioState?.sheets.find(
        (s) => s.name === studioState.selectedSheetName,
      ) ?? studioState?.sheets[0],
    [studioState],
  );

  const activeDraftKey = `${studioState?.selectedSourceFileId ?? "default"}::${activeSheet?.name ?? "default"}`;
  const draftValues = useMemo(
    () => draftsBySheet[activeDraftKey] ?? {},
    [activeDraftKey, draftsBySheet],
  );
  const setActiveSheetDraft = useCallback(
    (
      updater: (
        prev: Readonly<Record<string, number>>,
      ) => Readonly<Record<string, number>>,
    ) => {
      setDraftsBySheet((prev) => {
        const nextSheet = updater(prev[activeDraftKey] ?? {});
        if (Object.keys(nextSheet).length === 0) {
          const copy = { ...prev };
          delete copy[activeDraftKey];
          return copy;
        }
        return { ...prev, [activeDraftKey]: nextSheet };
      });
    },
    [activeDraftKey],
  );
  const clearActiveSheetDraft = useCallback(() => {
    setDraftsBySheet((prev) => {
      if (!(activeDraftKey in prev)) return prev;
      const copy = { ...prev };
      delete copy[activeDraftKey];
      return copy;
    });
  }, [activeDraftKey]);
  const dirtyFileIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [key, cells] of Object.entries(draftsBySheet)) {
      if (Object.keys(cells).length > 0) {
        const fileId = key.split("::")[0];
        if (fileId) ids.add(fileId);
      }
    }
    return ids;
  }, [draftsBySheet]);

  const pendingEdits = useMemo(() => {
    if (!studioState || !activeSheet) return [];
    const controls = studioState.editableControls;
    const out: {
      readonly cellRef: string;
      readonly sheetName: string;
      readonly value: number;
    }[] = [];
    for (const ctrl of controls) {
      const draft = draftValues[ctrl.cellRef];
      if (
        draft !== undefined &&
        Number.isFinite(draft) &&
        draft !== ctrl.value
      ) {
        out.push({
          cellRef: ctrl.cellRef,
          sheetName: activeSheet.name,
          value: draft,
        });
      }
    }
    return out;
  }, [activeSheet, draftValues, studioState]);

  const isDraftModified = pendingEdits.length > 0;
  const effectiveRevision = studioState
    ? isDraftModified
      ? studioState.currentRevision + 1
      : studioState.currentRevision
    : 1;

  async function handleApply(forceOverwrite = false) {
    if (!studioState?.selectedSourceFileId || pendingEdits.length === 0) return;
    const api = window.teyrin?.workStudio;
    if (!api) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await api.apply({
        createEditedCopy: createCopyOnApply,
        edits: pendingEdits,
        forceOverwriteExternalChange: forceOverwrite,
        projectId,
        projectName,
        sourceFileId: studioState.selectedSourceFileId,
      });
      setStudioState(updated);
      clearActiveSheetDraft();
      setStatusMessage(
        createCopyOnApply
          ? `Applied revision ${updated.currentRevision} and saved an edited copy.`
          : `Applied revision ${updated.currentRevision}.`,
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not apply edits.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleUndo() {
    if (isDraftModified) {
      clearActiveSheetDraft();
      setStatusMessage("Reverted unsaved draft values.");
      return;
    }
    const api = window.teyrin?.workStudio;
    if (!api || !studioState || studioState.revisions.length === 0) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await api.undo({
        projectId,
        projectName,
        ...(studioState.selectedSourceFileId
          ? { sourceFileId: studioState.selectedSourceFileId }
          : {}),
      });
      setStudioState(updated);
      clearActiveSheetDraft();
      setStatusMessage(`Restored revision ${updated.currentRevision}.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not undo.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRedo() {
    const api = window.teyrin?.workStudio;
    if (!api?.redo || !studioState?.redoAvailable) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const updated = await api.redo({
        projectId,
        projectName,
        ...(studioState.selectedSourceFileId
          ? { sourceFileId: studioState.selectedSourceFileId }
          : {}),
      });
      setStudioState(updated);
      clearActiveSheetDraft();
      setStatusMessage(`Reapplied revision ${updated.currentRevision}.`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Could not redo.");
    } finally {
      setBusy(false);
    }
  }

  function handleResetView() {
    setTableFilter("");
    setTableSort(null);
    setSelectedCellRef(null);
    setCompareOpen(false);
    setStatusMessage("Reset table filters, sort, and selection.");
  }

  async function handleReloadSource() {
    const api = window.teyrin?.workStudio;
    if (!api || !studioState?.selectedSourceFileId) return;
    setBusy(true);
    setErrorMessage(null);
    try {
      const updated = await api.reload({
        projectId,
        projectName,
        sourceFileId: studioState.selectedSourceFileId,
      });
      setStudioState(updated);
      clearActiveSheetDraft();
      setStatusMessage("Reloaded latest file data from source.");
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Could not reload source.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRegenerate() {
    const api = window.teyrin?.workStudio;
    if (!api || !studioState) return;
    setBusy(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const linkedFormats = Array.from(
        new Set(
          artifacts
            .map((a) => a.format)
            .filter(
              (f): f is "docx" | "pdf" | "pptx" | "xlsx" | "xml" =>
                f === "docx" ||
                f === "pdf" ||
                f === "pptx" ||
                f === "xlsx" ||
                f === "xml",
            ),
        ),
      );
      const targetFormats: readonly (
        "docx" | "pdf" | "pptx" | "xlsx" | "xml"
      )[] = linkedFormats.length > 0 ? linkedFormats : ["pdf", "xml"];
      const updated = await api.regenerate({
        formats: targetFormats,
        projectId,
        projectName,
        ...(studioState.selectedSourceFileId
          ? { sourceFileId: studioState.selectedSourceFileId }
          : {}),
      });
      setStudioState(updated);
      setStatusMessage(
        `Regenerated linked deliverables at revision ${updated.currentRevision}.`,
      );
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Could not regenerate linked deliverables.",
      );
    } finally {
      setBusy(false);
    }
  }

  const xmlTree = useMemo(
    () =>
      studioState?.xmlPreview ? parseXmlTreeSafe(studioState.xmlPreview) : null,
    [studioState?.xmlPreview],
  );

  const filteredSortedTableRows = useMemo(() => {
    if (!activeSheet) return [];
    const dataRows = activeSheet.rows.slice(1);
    const query = tableFilter.trim().toLowerCase();
    const filtered = !query
      ? dataRows
      : dataRows.filter((row) =>
          row.some((cell) =>
            String(cell.computed ?? cell.raw ?? "")
              .toLowerCase()
              .includes(query),
          ),
        );
    if (!tableSort) return filtered;
    return [...filtered].sort((leftRow, rightRow) => {
      const lCell = leftRow[tableSort.column];
      const rCell = rightRow[tableSort.column];
      const lNum =
        typeof lCell?.computed === "number" ? lCell.computed : Number.NaN;
      const rNum =
        typeof rCell?.computed === "number" ? rCell.computed : Number.NaN;
      if (Number.isFinite(lNum) && Number.isFinite(rNum)) {
        return tableSort.dir * (lNum - rNum);
      }
      return (
        tableSort.dir *
        String(lCell?.computed ?? lCell?.raw ?? "").localeCompare(
          String(rCell?.computed ?? rCell?.raw ?? ""),
          undefined,
          { numeric: true, sensitivity: "base" },
        )
      );
    });
  }, [activeSheet, tableFilter, tableSort]);

  const inspectedCell = useMemo(() => {
    if (!activeSheet || !selectedCellRef) return undefined;
    for (const row of activeSheet.rows) {
      for (const cell of row) {
        if (cell.ref === selectedCellRef) return cell;
      }
    }
    return undefined;
  }, [activeSheet, selectedCellRef]);

  function handleCopySummary() {
    if (!studioState) return;
    const summaryText = [
      `${studioState.projectName} — ${activeSheet?.name ?? "Summary"} (Rev ${effectiveRevision})`,
      ...studioState.metrics.map(
        (m) => `- ${m.label}: ${m.formattedValue} (${m.sourceRef})`,
      ),
    ].join("\n");
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(summaryText);
    }
    setCopiedSummary(true);
    globalThis.setTimeout(() => setCopiedSummary(false), 1600);
  }

  function handleCopyXml() {
    if (!studioState?.xmlPreview) return;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(studioState.xmlPreview);
    }
    setCopiedXml(true);
    globalThis.setTimeout(() => setCopiedXml(false), 1600);
  }

  function handleDrillToMetricSource(sourceRef: string) {
    const cellRef = extractCellRefFromSourceRef(sourceRef);
    setTableFilter("");
    setActiveTab("table");
    if (cellRef) setSelectedCellRef(cellRef);
  }

  function handleDrillToCategory(category: string) {
    setActiveTab("table");
    setTableFilter(category);
  }

  function handleDownloadCsv(mode: "full" | "view") {
    if (!activeSheet) return;
    const rows =
      mode === "view" ? filteredSortedTableRows : activeSheet.rows.slice(1);
    const csv = formatSheetRowsAsCsv(activeSheet.columns, rows);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${activeSheet.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-") || "sheet"}-${mode}.csv`;
    anchor.rel = "noopener";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  if (loading && !studioState) {
    return (
      <section
        aria-label="Work deliverable studio"
        className="work-studio"
        data-testid="work-studio"
      >
        <div
          className="panel-card work-studio__empty"
          data-testid="work-studio-loading"
        >
          <p className="muted">Loading project data…</p>
        </div>
      </section>
    );
  }

  if (!studioState || (studioState.empty && artifacts.length === 0)) {
    return (
      <section
        aria-label="Work deliverable studio"
        className="work-studio"
        data-testid="work-studio"
      >
        <div
          className="panel-card work-studio__empty"
          data-testid="work-studio-empty"
        >
          <span className="work-studio__eyebrow">{projectName}</span>
          <h3>No spreadsheets or deliverables yet</h3>
          <p className="muted">
            Add a spreadsheet (Excel, CSV, or TSV) or ask Teyrin in Chat to
            create a report or workbook for this project. Real data, formulas,
            and linked deliverables will appear here automatically.
          </p>
        </div>
      </section>
    );
  }

  if (!studioState.hasSpreadsheet) {
    return (
      <section
        aria-label="Work deliverable studio"
        className="work-studio"
        data-testid="work-studio"
      >
        <div
          className="panel-card work-studio__empty"
          data-testid="work-studio-no-spreadsheet"
        >
          <div className="work-studio__head">
            <div>
              <span className="work-studio__eyebrow">
                {studioState.projectName}
              </span>
              <h3>No tabular spreadsheet in this project</h3>
            </div>
            <span className="pill">
              {studioState.nonSpreadsheetFiles.length} file
              {studioState.nonSpreadsheetFiles.length === 1 ? "" : "s"} ·{" "}
              {artifacts.length} deliverable
              {artifacts.length === 1 ? "" : "s"}
            </span>
          </div>
          <p className="muted">
            Upload an Excel workbook (.xlsx), CSV, or TSV file to unlock live
            spreadsheet controls and visualisations, or open existing project
            files and deliverables below.
          </p>
          <ul className="item-list">
            {studioState.nonSpreadsheetFiles.map((file) => (
              <li className="item-row" key={file.fileId}>
                <div className="item-row__main">
                  <strong>{file.displayName}</strong>
                  <span className="muted">{file.mediaType}</span>
                </div>
                <span className="pill">Source file</span>
              </li>
            ))}
            {artifacts.map((art) => (
              <li className="item-row" key={art.artifactId}>
                <div className="item-row__main">
                  <strong>{art.title}</strong>
                  <span className="muted">
                    {art.format.toUpperCase()} deliverable
                  </span>
                </div>
                {onOpenArtifact && (
                  <button
                    className="secondary-button"
                    onClick={() => onOpenArtifact(art)}
                    type="button"
                  >
                    Open
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      </section>
    );
  }

  const selectedSource = studioState.sources.find(
    (s) => s.fileId === studioState.selectedSourceFileId,
  );
  const deliverableNodes = studioState.dependencies.filter(
    (d) => d.kind === "deliverable",
  );
  const hasStaleDeliverables =
    isDraftModified ||
    studioState.sourceModifiedExternally ||
    deliverableNodes.some((d) => d.stale);

  const chartSeriesUnitCount = new Set(
    (studioState.chart?.series ?? []).map(
      (s) => `${s.currency ?? ""}:${s.unit ?? ""}`,
    ),
  ).size;
  const chartSeriesMaxAbs = (studioState.chart?.series ?? []).map((s) =>
    Math.max(1, ...s.values.map((v) => (v === null ? 0 : Math.abs(v)))),
  );
  // Max magnitude across all chart values (or per-series when units differ)
  const chartMaxAbs = studioState.chart ? Math.max(1, ...chartSeriesMaxAbs) : 1;

  return (
    <section
      aria-label="Work deliverable studio"
      className="work-studio"
      data-testid="work-studio"
    >
      {errorMessage && (
        <div className="status-banner status-banner--error" role="alert">
          {errorMessage}
        </div>
      )}
      {studioState.lastExportErrors &&
        Object.keys(studioState.lastExportErrors).length > 0 && (
          <div
            className="status-banner status-banner--warning"
            data-testid="work-studio-export-errors"
            role="alert"
          >
            <strong>
              Export issue (previous outputs kept and marked stale):{" "}
            </strong>
            {Object.entries(studioState.lastExportErrors)
              .map(([fmt, msg]) => `${fmt.toUpperCase()}: ${msg}`)
              .join(" · ")}
          </div>
        )}
      {statusMessage && (
        <div className="status-banner" role="status">
          {statusMessage}
        </div>
      )}
      {studioState.sourceModifiedExternally && (
        <div
          className="status-banner status-banner--warning work-studio__conflict"
          data-testid="work-studio-conflict-banner"
          role="alert"
        >
          <span>
            {studioState.conflictMessage ??
              "Source file changed externally since your last revision."}
          </span>
          <div className="work-studio__actions">
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => void handleReloadSource()}
              type="button"
            >
              Reload from source
            </button>
            {isDraftModified && (
              <button
                className="primary-button"
                disabled={busy}
                onClick={() => void handleApply(true)}
                type="button"
              >
                Overwrite anyway
              </button>
            )}
          </div>
        </div>
      )}

      {studioState.sources.length > 1 && (
        <div
          aria-label="Open source workbooks"
          className="work-studio__tabs"
          data-testid="work-studio-file-tabs"
          role="tablist"
        >
          {studioState.sources.map((src) => {
            const active = src.fileId === studioState.selectedSourceFileId;
            const dirty = dirtyFileIds.has(src.fileId);
            return (
              <button
                aria-selected={active}
                className={
                  active
                    ? "work-studio__tab work-studio__tab--active"
                    : "work-studio__tab"
                }
                key={src.fileId}
                onClick={() => void loadStudio({ sourceFileId: src.fileId })}
                role="tab"
                type="button"
              >
                {src.displayName}
                {dirty ? " ●" : ""}
              </button>
            );
          })}
        </div>
      )}

      <div className="work-studio__split">
        <div className="work-studio__source panel-card">
          <div className="work-studio__source-head">
            <span className="work-studio__eyebrow">
              {studioState.projectName} · Source data
            </span>
            <div
              style={{
                alignItems: "center",
                display: "flex",
                flexWrap: "wrap",
                gap: "0.45rem",
              }}
            >
              <strong>{selectedSource?.displayName ?? "Workbook"}</strong>
              <span
                className={
                  studioState.sourceModifiedExternally || isDraftModified
                    ? "pill pill--warning"
                    : "pill"
                }
                data-testid="work-studio-save-status"
              >
                {busy
                  ? "Saving…"
                  : studioState.sourceModifiedExternally
                    ? "External change"
                    : isDraftModified
                      ? "Unsaved edits"
                      : `Saved · Rev ${studioState.currentRevision}`}
              </span>
            </div>
          </div>

          {studioState.sources.length > 1 && (
            <label className="work-studio__field">
              <span className="work-studio__eyebrow">Source workbook</span>
              <select
                aria-label="Source workbook"
                className="work-studio__select"
                data-testid="work-studio-source-select"
                onChange={(e) =>
                  void loadStudio({ sourceFileId: e.target.value })
                }
                value={studioState.selectedSourceFileId ?? ""}
              >
                {studioState.sources.map((src) => (
                  <option key={src.fileId} value={src.fileId}>
                    {src.displayName} ({src.format.toUpperCase()})
                  </option>
                ))}
              </select>
            </label>
          )}

          {studioState.sheets.length > 1 && (
            <label className="work-studio__field">
              <span className="work-studio__eyebrow">Worksheet</span>
              <select
                aria-label="Worksheet"
                className="work-studio__select"
                data-testid="work-studio-sheet-select"
                onChange={(e) =>
                  void loadStudio({
                    sheetName: e.target.value,
                    ...(studioState.selectedSourceFileId
                      ? { sourceFileId: studioState.selectedSourceFileId }
                      : {}),
                  })
                }
                value={activeSheet?.name ?? ""}
              >
                {studioState.sheets.map((sheet) => (
                  <option key={sheet.name} value={sheet.name}>
                    {sheet.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {studioState.editableControls.length > 0 ? (
            <div className="work-studio__controls">
              {studioState.editableControls.map((ctrl) => {
                const currentVal = draftValues[ctrl.cellRef] ?? ctrl.value;
                return (
                  <label
                    className="work-studio__control"
                    htmlFor={`work-ctrl-${ctrl.cellRef}`}
                    key={ctrl.cellRef}
                  >
                    <div className="work-studio__control-row">
                      <span>{ctrl.label}</span>
                      <strong>
                        {formatControlNumber(
                          currentVal,
                          ctrl.currency,
                          ctrl.unit,
                        )}
                      </strong>
                    </div>
                    <input
                      aria-label={ctrl.label}
                      data-testid={`work-studio-control-${ctrl.cellRef}`}
                      id={`work-ctrl-${ctrl.cellRef}`}
                      max={ctrl.max}
                      min={ctrl.min}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        if (Number.isFinite(next)) {
                          setActiveSheetDraft((prev) => ({
                            ...prev,
                            [ctrl.cellRef]: next,
                          }));
                        }
                      }}
                      step={ctrl.step}
                      type="range"
                      value={currentVal}
                    />
                    <div className="work-studio__range-labels muted">
                      <span>
                        {formatControlNumber(
                          ctrl.min,
                          ctrl.currency,
                          ctrl.unit,
                        )}
                      </span>
                      <span>{ctrl.cellRef}</span>
                      <span>
                        {formatControlNumber(
                          ctrl.max,
                          ctrl.currency,
                          ctrl.unit,
                        )}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>
          ) : (
            <p className="muted">
              This sheet contains read-only records/dates (
              {Math.max(0, (activeSheet?.rows.length ?? 1) - 1)} rows). Inspect
              the table, XML export, or linked deliverables on the right.
            </p>
          )}

          <div className="work-studio__linked-box">
            <span className="work-studio__eyebrow">Revision state</span>
            <p className="work-studio__linked-title">
              {activeSheet?.name ?? "Sheet"} · Revision {effectiveRevision}
            </p>
            <p className="muted work-studio__linked-meta">
              {isDraftModified
                ? `${pendingEdits.length} pending edit${pendingEdits.length === 1 ? "" : "s"} awaiting Apply`
                : `Revision ${studioState.currentRevision} saved (${studioState.revisions.length} applied edit${studioState.revisions.length === 1 ? "" : "s"})`}
            </p>
            <label className="work-studio__checkbox">
              <input
                checked={createCopyOnApply}
                onChange={(e) => setCreateCopyOnApply(e.target.checked)}
                type="checkbox"
              />
              <span>Save edited workbook copy when applying</span>
            </label>
          </div>

          <div className="work-studio__actions">
            <button
              className="primary-button"
              data-testid="work-studio-apply"
              disabled={busy || !isDraftModified}
              onClick={() => void handleApply(false)}
              type="button"
            >
              Apply
            </button>
            <button
              className="secondary-button"
              data-testid="work-studio-undo"
              disabled={
                busy || (!isDraftModified && studioState.revisions.length === 0)
              }
              onClick={() => void handleUndo()}
              type="button"
            >
              Undo
            </button>
            <button
              className="secondary-button"
              data-testid="work-studio-redo"
              disabled={busy || !studioState.redoAvailable}
              onClick={() => void handleRedo()}
              type="button"
            >
              Redo
            </button>
            <button
              aria-pressed={compareOpen}
              className="secondary-button"
              data-testid="work-studio-compare"
              onClick={() => setCompareOpen((open) => !open)}
              type="button"
            >
              Compare
            </button>
            {(tableFilter.length > 0 ||
              tableSort !== null ||
              selectedCellRef !== null ||
              compareOpen) && (
              <button
                className="secondary-button"
                data-testid="work-studio-reset-view"
                onClick={handleResetView}
                type="button"
              >
                Reset view
              </button>
            )}
            <button
              className="secondary-button"
              data-testid="work-studio-regenerate"
              disabled={busy}
              onClick={() => void handleRegenerate()}
              type="button"
            >
              Regenerate
            </button>
          </div>
        </div>

        <div className="work-studio__output panel-card">
          <div
            aria-label="Deliverable output view"
            className="work-studio__tabs"
            role="tablist"
          >
            {(
              [
                { id: "overview", label: "Summary & chart" },
                { id: "table", label: "Data & formulas" },
                { id: "xml", label: "XML export" },
                { id: "sources", label: "Sources & links" },
              ] as const
            ).map((tab) => (
              <button
                aria-selected={activeTab === tab.id}
                className={
                  activeTab === tab.id
                    ? "work-studio__tab work-studio__tab--active"
                    : "work-studio__tab"
                }
                data-testid={`work-studio-tab-${tab.id}`}
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                role="tab"
                type="button"
              >
                {tab.label}
              </button>
            ))}
          </div>

          {activeTab === "overview" && (
            <div className="work-studio__brief" data-testid="work-studio-brief">
              <div className="work-studio__head">
                <div>
                  <h3 className="work-studio__headline">
                    {activeSheet?.name ?? selectedSource?.displayName}
                  </h3>
                  <p className="work-studio__rationale muted">
                    {selectedSource?.displayName} ·{" "}
                    {Math.max(0, (activeSheet?.rows.length ?? 1) - 1)} rows ·{" "}
                    {activeSheet?.formulaCount ?? 0} formula
                    {(activeSheet?.formulaCount ?? 0) === 1 ? "" : "s"}
                  </p>
                </div>
                <button
                  className="secondary-button"
                  data-testid="work-studio-copy-summary"
                  onClick={handleCopySummary}
                  type="button"
                >
                  {copiedSummary ? "Copied" : "Copy summary"}
                </button>
              </div>

              {studioState.metrics.length > 0 && (
                <div className="work-studio__metrics">
                  {studioState.metrics.map((metric) => {
                    const metricKey =
                      metric.id ||
                      metric.label.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
                    return (
                      <button
                        aria-label={`Inspect source cell ${metric.sourceRef} for ${metric.label}`}
                        className="work-studio__metric work-studio__metric-btn"
                        data-testid={`work-studio-metric-btn-${metricKey}`}
                        key={metricKey}
                        onClick={() =>
                          handleDrillToMetricSource(metric.sourceRef)
                        }
                        title={`Jump to ${metric.sourceRef} in Data & formulas`}
                        type="button"
                      >
                        <span className="work-studio__eyebrow">
                          {metric.label}
                        </span>
                        <strong data-testid={`work-studio-metric-${metricKey}`}>
                          {metric.formattedValue}
                        </strong>
                        <span className="muted work-studio__metric-ref">
                          {metric.sourceRef} · View cell
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {studioState.chart && (
                <div
                  className="work-studio__chart"
                  data-testid="work-studio-chart"
                >
                  <div className="work-studio__chart-legend">
                    {studioState.chart.series.map((s, sIdx) => (
                      <span className="work-studio__legend-item" key={s.name}>
                        <span
                          className="work-studio__legend-swatch"
                          style={{
                            backgroundColor:
                              SERIES_COLORS[sIdx % SERIES_COLORS.length],
                          }}
                        />
                        {s.name}
                      </span>
                    ))}
                  </div>
                  <div className="work-studio__bars">
                    {studioState.chart.categories.map((cat, catIdx) => (
                      <button
                        aria-label={`Filter data table to ${cat}`}
                        className="work-studio__bar-group work-studio__bar-group-btn"
                        data-testid={`work-studio-chart-row-${catIdx}`}
                        key={`${cat}-${catIdx}`}
                        onClick={() => handleDrillToCategory(cat)}
                        title={`Filter Data & formulas to ${cat}`}
                        type="button"
                      >
                        <span className="work-studio__bar-label" title={cat}>
                          {cat}
                        </span>
                        <div className="work-studio__bar-series-list">
                          {studioState.chart!.series.map((s, sIdx) => {
                            const val = s.values[catIdx];
                            const denom =
                              chartSeriesUnitCount > 1
                                ? (chartSeriesMaxAbs[sIdx] ?? chartMaxAbs)
                                : chartMaxAbs;
                            const pct =
                              val === null || val === undefined
                                ? 0
                                : Math.max(
                                    3,
                                    Math.round((Math.abs(val) / denom) * 100),
                                  );
                            const isNeg =
                              val !== null && val !== undefined && val < 0;
                            return (
                              <div
                                className="work-studio__bar-row"
                                key={s.name}
                              >
                                <div className="work-studio__bar-track">
                                  <div
                                    className={
                                      isNeg
                                        ? "work-studio__bar-fill work-studio__bar-fill--negative"
                                        : "work-studio__bar-fill"
                                    }
                                    data-testid="work-studio-bar-fill"
                                    style={{
                                      backgroundColor: isNeg
                                        ? "var(--teyrin-danger)"
                                        : SERIES_COLORS[
                                            sIdx % SERIES_COLORS.length
                                          ],
                                      display: "block",
                                      height: "100%",
                                      minHeight: "10px",
                                      width: `${pct}%`,
                                    }}
                                  />
                                </div>
                                <span className="work-studio__bar-val">
                                  {val === null || val === undefined
                                    ? "Missing"
                                    : formatControlNumber(
                                        val,
                                        s.currency,
                                        s.unit,
                                      )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {compareOpen && (
                <div
                  className="work-studio__compare"
                  data-testid="work-studio-compare-panel"
                >
                  <strong>
                    Compare: Baseline rev 1 vs Current rev{" "}
                    {studioState.currentRevision}
                  </strong>
                  {studioState.compare ? (
                    <>
                      {studioState.compare.cellDiffs.map((diff) => (
                        <span key={`${diff.sheetName}:${diff.cellRef}`}>
                          {diff.sheetName}!{diff.cellRef} ({diff.label}):{" "}
                          {String(diff.previousValue ?? "—")} →{" "}
                          {String(diff.nextValue ?? "—")}
                        </span>
                      ))}
                      {studioState.compare.metricDiffs.map((md) => (
                        <span key={md.label}>
                          {md.label}: {md.fromFormatted} → {md.toFormatted}
                        </span>
                      ))}
                      {studioState.revisions.length > 0 && (
                        <span className="muted">
                          Revision history: {studioState.revisions.length}{" "}
                          applied snapshot
                          {studioState.revisions.length === 1 ? "" : "s"}
                        </span>
                      )}
                    </>
                  ) : (
                    <span className="muted">
                      No applied differences from the baseline revision yet.
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {activeTab === "table" && activeSheet && (
            <div className="work-studio__table-section">
              <div className="work-studio__table-toolbar">
                <input
                  aria-label="Filter worksheet rows"
                  className="md-table-filter"
                  data-testid="work-studio-table-filter"
                  onChange={(e) => setTableFilter(e.target.value)}
                  placeholder="Filter rows or formulas…"
                  type="search"
                  value={tableFilter}
                />
                <details className="work-studio__export-menu">
                  <summary className="secondary-button">Export</summary>
                  <div
                    className="work-studio__actions"
                    style={{ marginTop: "0.4rem" }}
                  >
                    <button
                      className="secondary-button"
                      data-testid="work-studio-export-view-csv"
                      onClick={() => handleDownloadCsv("view")}
                      type="button"
                    >
                      Export view CSV
                    </button>
                    <button
                      className="secondary-button"
                      data-testid="work-studio-export-full-csv"
                      onClick={() => handleDownloadCsv("full")}
                      type="button"
                    >
                      Export full CSV
                    </button>
                  </div>
                </details>
              </div>
              {inspectedCell && (
                <div
                  className="work-studio__table-inspector"
                  data-testid="work-studio-cell-inspector"
                >
                  <strong>{inspectedCell.ref}</strong>
                  <span>
                    Value:{" "}
                    {inspectedCell.missing
                      ? "Missing"
                      : typeof inspectedCell.computed === "number"
                        ? formatControlNumber(
                            inspectedCell.computed,
                            inspectedCell.currency,
                            inspectedCell.unit,
                          )
                        : String(inspectedCell.computed ?? "")}
                  </span>
                  {inspectedCell.formula && (
                    <span className="muted">
                      Formula: <code>={inspectedCell.formula}</code>
                    </span>
                  )}
                </div>
              )}
              <div
                className="work-studio__table-wrap"
                data-testid="work-studio-table"
              >
                <table className="work-studio__table">
                  <thead>
                    <tr>
                      {activeSheet.columns.map((col) => {
                        const isSorted = tableSort?.column === col.index;
                        return (
                          <th
                            aria-sort={
                              isSorted
                                ? tableSort.dir === 1
                                  ? "ascending"
                                  : "descending"
                                : "none"
                            }
                            key={col.index}
                          >
                            <button
                              className="md-table-sort"
                              onClick={() =>
                                setTableSort((prev) =>
                                  !prev || prev.column !== col.index
                                    ? { column: col.index, dir: 1 }
                                    : prev.dir === 1
                                      ? { column: col.index, dir: -1 }
                                      : null,
                                )
                              }
                              type="button"
                            >
                              {col.name}
                              <span className="muted"> ({col.kind})</span>
                              <span
                                aria-hidden="true"
                                className="md-table-sort__icon"
                              >
                                {isSorted
                                  ? tableSort.dir === 1
                                    ? "↑"
                                    : "↓"
                                  : "↕"}
                              </span>
                            </button>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSortedTableRows
                      .slice(0, visibleRowLimit)
                      .map((row, rIdx) => (
                        <tr key={row[0]?.ref ?? rIdx}>
                          {row.map((cell) => {
                            const isSelected = selectedCellRef === cell.ref;
                            return (
                              <td
                                className={cell.missing ? "muted" : undefined}
                                data-interactive="true"
                                data-selected={isSelected ? "true" : undefined}
                                key={cell.ref}
                                onClick={() =>
                                  setSelectedCellRef((prev) =>
                                    prev === cell.ref ? null : cell.ref,
                                  )
                                }
                                title={
                                  cell.formula ? `=${cell.formula}` : cell.ref
                                }
                              >
                                {cell.missing
                                  ? "—"
                                  : typeof cell.computed === "number"
                                    ? formatControlNumber(
                                        cell.computed,
                                        cell.currency,
                                        cell.unit,
                                      )
                                    : String(cell.computed ?? "")}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                  </tbody>
                </table>
                {filteredSortedTableRows.length > visibleRowLimit && (
                  <div style={{ padding: "8px 12px", textAlign: "center" }}>
                    <button
                      className="secondary-button"
                      onClick={() => setVisibleRowLimit((prev) => prev + 200)}
                      type="button"
                    >
                      Show more rows (showing {visibleRowLimit} of{" "}
                      {filteredSortedTableRows.length})
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {activeTab === "xml" && (
            <div className="work-studio__xml">
              <div className="work-studio__xml-head">
                <div
                  className="md-segmented"
                  role="group"
                  aria-label="XML view"
                >
                  <button
                    aria-pressed={xmlMode === "tree"}
                    className={
                      xmlMode === "tree"
                        ? "md-seg-btn md-seg-btn--active"
                        : "md-seg-btn"
                    }
                    data-testid="work-studio-xml-mode-tree"
                    onClick={() => setXmlMode("tree")}
                    type="button"
                  >
                    Tree
                  </button>
                  <button
                    aria-pressed={xmlMode === "source"}
                    className={
                      xmlMode === "source"
                        ? "md-seg-btn md-seg-btn--active"
                        : "md-seg-btn"
                    }
                    data-testid="work-studio-xml-mode-source"
                    onClick={() => setXmlMode("source")}
                    type="button"
                  >
                    Source
                  </button>
                </div>
                <button
                  className="secondary-button"
                  data-testid="work-studio-xml-copy"
                  onClick={handleCopyXml}
                  type="button"
                >
                  {copiedXml ? "Copied" : "Copy XML"}
                </button>
              </div>
              {xmlMode === "tree" && xmlTree ? (
                <div
                  className="work-studio__xml-tree"
                  data-testid="work-studio-xml-tree"
                >
                  <XmlTreeBranch isRoot node={xmlTree} />
                </div>
              ) : (
                <pre
                  className="work-studio__xml-code work-studio__code"
                  data-testid="work-studio-xml-code"
                >
                  {studioState.xmlPreview}
                </pre>
              )}
              <p className="muted work-studio__xml-meta">
                Generated from {activeSheet?.name ?? "active sheet"} · Revision{" "}
                {effectiveRevision}
              </p>
            </div>
          )}

          {activeTab === "sources" && (
            <div className="work-studio__sources">
              <ul className="item-list">
                {studioState.sources.map((src) => (
                  <li className="item-row" key={src.fileId}>
                    <div className="item-row__main">
                      <strong>{src.displayName}</strong>
                      <span className="muted">
                        Source {src.format.toUpperCase()} · Hash{" "}
                        {src.contentHash.slice(0, 8)}
                      </span>
                    </div>
                    <span
                      className={
                        studioState.sourceModifiedExternally
                          ? "pill pill--warning"
                          : "pill"
                      }
                    >
                      {studioState.sourceModifiedExternally
                        ? "Modified externally"
                        : `Revision ${studioState.currentRevision}`}
                    </span>
                  </li>
                ))}
                {deliverableNodes.map((node) => {
                  const matchingArt = artifacts.find(
                    (a) => a.artifactId === node.artifactId,
                  );
                  return (
                    <li className="item-row" key={node.id}>
                      <div className="item-row__main">
                        <strong>{node.label}</strong>
                        <span className="muted">
                          {node.format.toUpperCase()} deliverable · Derived at
                          revision {node.revisionId}
                        </span>
                      </div>
                      <span
                        className={
                          node.stale || hasStaleDeliverables
                            ? "pill pill--warning"
                            : "pill"
                        }
                        data-testid="work-studio-stale-badge"
                      >
                        {node.stale || isDraftModified
                          ? "Update available"
                          : "Current"}
                      </span>
                      {matchingArt && onOpenArtifact && (
                        <button
                          className="secondary-button"
                          onClick={() => onOpenArtifact(matchingArt)}
                          type="button"
                        >
                          Open
                        </button>
                      )}
                    </li>
                  );
                })}
                {deliverableNodes.length === 0 && (
                  <li className="item-row">
                    <div className="item-row__main">
                      <strong>No linked deliverables yet</strong>
                      <span className="muted">
                        Click Regenerate to produce PDF and XML outputs directly
                        from {selectedSource?.displayName}.
                      </span>
                    </div>
                    <span
                      className={
                        hasStaleDeliverables ? "pill pill--warning" : "pill"
                      }
                      data-testid="work-studio-stale-badge"
                    >
                      {isDraftModified ? "Update available" : "Ready"}
                    </span>
                  </li>
                )}
              </ul>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
