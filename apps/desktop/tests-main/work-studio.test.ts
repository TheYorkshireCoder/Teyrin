import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as officeWriter from "@teyrin/office-writer";

import {
  sha256OfBytes,
  WorkStudioConflictError,
  WorkStudioServiceV1,
  type WorkStudioArtifactEntryV1,
  type WorkStudioFileBytesV1,
  type WorkStudioFileEntryV1,
  type WorkStudioHostAdapterV1,
} from "../src/main/work-studio-service.js";

const PILOT_FORBIDDEN_STRINGS = [
  "Delivery.xlsx",
  "Hold the pilot",
  "3,630",
  "4,070",
  "1,045",
] as const;

function assertNoPilotStrings(value: unknown): void {
  const serialized = JSON.stringify(value);
  for (const forbidden of PILOT_FORBIDDEN_STRINGS) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `Found hardcoded pilot string "${forbidden}" in Work Studio payload`,
    );
  }
}

function createInMemoryHost() {
  const projectFiles = new Map<string, WorkStudioFileBytesV1[]>();
  const projectArtifacts = new Map<string, WorkStudioArtifactEntryV1[]>();

  const adapter: WorkStudioHostAdapterV1 = {
    createDeliverable: async ({ format, projectId, title }) => {
      const artifactId = `art_${format}_${(projectArtifacts.get(projectId)?.length ?? 0) + 1}`;
      const list = projectArtifacts.get(projectId) ?? [];
      list.push({
        artifactId,
        createdAt: "2026-12-16T10:00:00.000Z",
        format,
        projectId,
        title,
      });
      projectArtifacts.set(projectId, list);
      return { artifactId, format, title };
    },
    listProjectArtifacts: (projectId) => projectArtifacts.get(projectId) ?? [],
    listProjectFiles: (projectId) =>
      (projectFiles.get(projectId) ?? []).map((f): WorkStudioFileEntryV1 => ({
        displayName: f.displayName,
        fileId: f.fileId,
        mediaType: f.mediaType,
        projectId,
      })),
    readFileBytes: (projectId, fileId) =>
      (projectFiles.get(projectId) ?? []).find((f) => f.fileId === fileId),
    writeEditedWorkbook: async ({
      bytes,
      displayName,
      fileId,
      projectId,
      replaceOriginal,
    }) => {
      const list = projectFiles.get(projectId) ?? [];
      const sha256 = sha256OfBytes(bytes);
      if (replaceOriginal) {
        const idx = list.findIndex((f) => f.fileId === fileId);
        if (idx >= 0) {
          list[idx] = { ...list[idx]!, bytes, sha256 };
        }
        return { fileId, sha256 };
      }
      const copyId = `${fileId}_copy_${list.length + 1}`;
      list.push({
        bytes,
        displayName: displayName.replace(/\.xlsx$/iu, " (edited).xlsx"),
        fileId: copyId,
        mediaType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sha256,
      });
      projectFiles.set(projectId, list);
      return { fileId: copyId, sha256 };
    },
  };

  return {
    adapter,
    addArtifact(projectId: string, art: WorkStudioArtifactEntryV1) {
      const list = projectArtifacts.get(projectId) ?? [];
      list.push(art);
      projectArtifacts.set(projectId, list);
    },
    addFile(
      projectId: string,
      fileId: string,
      displayName: string,
      mediaType: string,
      bytes: Uint8Array,
    ) {
      const list = projectFiles.get(projectId) ?? [];
      list.push({
        bytes,
        displayName,
        fileId,
        mediaType,
        sha256: sha256OfBytes(bytes),
      });
      projectFiles.set(projectId, list);
    },
    replaceBytesExternally(
      projectId: string,
      fileId: string,
      nextBytes: Uint8Array,
    ) {
      const list = projectFiles.get(projectId) ?? [];
      const idx = list.findIndex((f) => f.fileId === fileId);
      assert.ok(idx >= 0);
      list[idx] = {
        ...list[idx]!,
        bytes: nextBytes,
        sha256: sha256OfBytes(nextBytes),
      };
    },
  };
}

test("Phase 2 Work Studio handles empty projects, diverse domain datasets, negative/missing values, persistence across restart, external modification conflicts, and cross-project isolation", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "teyrin-work-studio-"));
  try {
    const host = createInMemoryHost();
    let service = new WorkStudioServiceV1({
      adapter: host.adapter,
      now: () => "2026-12-16T10:15:00.000Z",
      storageDirectory: storageDir,
    });

    // 1. Empty project displays an honest empty state with zero pilot strings
    const emptyState = await service.loadProject({
      projectId: "proj-empty",
      projectName: "Garden Centre Restock",
    });
    assert.equal(emptyState.empty, true);
    assert.equal(emptyState.hasSpreadsheet, false);
    assert.equal(emptyState.sources.length, 0);
    assert.equal(emptyState.editableControls.length, 0);
    assert.equal(emptyState.metrics.length, 0);
    assertNoPilotStrings(emptyState);

    // 2. Construction project cost report (.xlsx with formulas and GBP values)
    const constructionBytes = (
      await officeWriter.buildOfficeFile({
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["Trade", "Budget (£)", "Committed (£)", "Variance (£)"],
            name: "Cost Report",
            rows: [
              ["Groundworks", 42000, 44500, "=B2-C2"],
              ["Timber Frame", 68500, 65000, "=B3-C3"],
              ["MEP Services", 31200, 31200, "=B4-C4"],
              ["Total", "=SUM(B2:B4)", "=SUM(C2:C4)", "=SUM(D2:D4)"],
            ],
          },
          {
            columns: ["Item", "Rate (£)"],
            name: "Preliminaries",
            rows: [["Site Welfare", 1200]],
          },
        ],
        title: "Bridgewater Hall Costs",
      })
    ).bytes;
    host.addFile(
      "proj-construction",
      "file-const-1",
      "Bridgewater-Cost-Report.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      constructionBytes,
    );
    host.addArtifact("proj-construction", {
      artifactId: "art-const-pdf",
      createdAt: "2026-12-16T09:00:00.000Z",
      format: "pdf",
      projectId: "proj-construction",
      title: "Executive Cost Summary",
    });

    const constState = await service.loadProject({
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
    });
    assert.equal(constState.empty, false);
    assert.equal(constState.hasSpreadsheet, true);
    assert.equal(constState.sheets.length, 2);
    assert.equal(constState.selectedSheetName, "Cost Report");
    assert.ok(constState.editableControls.some((c) => c.cellRef === "B2"));
    assert.ok(
      constState.metrics.some(
        (m) => m.numericValue === 141700 && m.currency === "£",
      ),
    );
    assert.match(constState.xmlPreview, /Bridgewater-Cost-Report\.xlsx/);
    assertNoPilotStrings(constState);

    // 3. Retail inventory workbook
    const retailBytes = (
      await officeWriter.buildOfficeFile({
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["SKU", "Stock Units", "Unit Price ($)", "Valuation ($)"],
            name: "Inventory",
            rows: [
              ["SKU-101 Espresso", 180, 24.5, "=B2*C2"],
              ["SKU-204 Kettle", 65, 89, "=B3*C3"],
              ["SKU-309 Grinder", 42, 145, "=B4*C4"],
              ["Total", "=SUM(B2:B4)", "", "=SUM(D2:D4)"],
            ],
          },
        ],
        title: "Retail Stock Q4",
      })
    ).bytes;
    host.addFile(
      "proj-retail",
      "file-retail-1",
      "Retail-Inventory-Q4.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      retailBytes,
    );
    const retailState = await service.loadProject({
      projectId: "proj-retail",
      projectName: "Northside Roasters",
    });
    assert.equal(retailState.hasSpreadsheet, true);
    assert.equal(retailState.metrics[0]?.currency, undefined); // Total units = 287
    assert.ok(retailState.metrics.some((m) => m.numericValue === 287));
    assert.ok(
      retailState.metrics.some(
        (m) => m.numericValue === 16285 && m.currency === "$",
      ),
    );
    assertNoPilotStrings(retailState);

    // 4. Personal expenditure spreadsheet (.csv)
    const csvText = [
      "Category,Monthly Spend (£),Budget (£),Status",
      "Housing,1450.00,1500.00,On track",
      "Groceries,485.50,550.00,Under budget",
      "Transport,162.25,200.00,Under budget",
      "Utilities,210.00,200.00,Slightly over",
    ].join("\n");
    host.addFile(
      "proj-personal",
      "file-exp-csv",
      "Personal-Expenditure-2026.csv",
      "text/csv",
      Buffer.from(csvText, "utf8"),
    );
    const personalState = await service.loadProject({
      projectId: "proj-personal",
      projectName: "Personal Budget",
    });
    assert.equal(personalState.hasSpreadsheet, true);
    assert.equal(personalState.sources[0]?.format, "csv");
    assert.ok(
      personalState.metrics.some(
        (m) => m.numericValue === 2307.75 && m.currency === "£",
      ),
    );
    assertNoPilotStrings(personalState);

    // 5. Project programme with dates and milestones
    const programmeCsv = [
      "Milestone,Target Date,Owner,Progress (%)",
      "Concept Freeze,2026-03-15,A. Patel,100%",
      "Planning Submission,2026-05-01,R. Hughes,85%",
      "Structural Signoff,2026-07-20,K. Chen,40%",
      "Handover,2026-10-30,A. Patel,0%",
    ].join("\n");
    host.addFile(
      "proj-programme",
      "file-prog-1",
      "Programme-Milestones.csv",
      "text/csv",
      Buffer.from(programmeCsv, "utf8"),
    );
    const progState = await service.loadProject({
      projectId: "proj-programme",
      projectName: "Civic Annex Programme",
    });
    assert.equal(progState.hasSpreadsheet, true);
    assert.equal(progState.sheets[0]?.columns[1]?.kind, "date");
    assert.equal(progState.sheets[0]?.columns[3]?.kind, "percent");
    assertNoPilotStrings(progState);

    // 6. Dataset with negative values and missing cells (never coerced to 0)
    const negCsv = [
      "Region,Quarter Net (£),Margin (%)",
      "North,-1250.50,-4.2%",
      "Midlands,,3.8%",
      "South,3400.00,11.5%",
    ].join("\n");
    host.addFile(
      "proj-negatives",
      "file-neg-1",
      "Regional-Variance.csv",
      "text/csv",
      Buffer.from(negCsv, "utf8"),
    );
    const negState = await service.loadProject({
      projectId: "proj-negatives",
      projectName: "Variance Review",
    });
    assert.equal(negState.sheets[0]?.columns[1]?.hasNegative, true);
    assert.equal(negState.sheets[0]?.columns[1]?.missingCount, 1);
    const midlandsCell = negState.sheets[0]?.rows[2]?.[1];
    assert.equal(midlandsCell?.missing, true);
    assert.equal(midlandsCell?.computed, null);
    const negChartSeries = negState.chart?.series[0];
    assert.deepEqual(negChartSeries?.values, [-1250.5, null, 3400]);

    // 7. Opening two unrelated projects consecutively never leaks data between projects
    const againConstruction = await service.loadProject({
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
    });
    assert.equal(
      againConstruction.sources.some((s) => s.displayName.includes("Retail")),
      false,
    );
    const againRetail = await service.loadProject({
      projectId: "proj-retail",
      projectName: "Northside Roasters",
    });
    assert.equal(
      againRetail.sources.some((s) => s.displayName.includes("Bridgewater")),
      false,
    );

    // 8. Editing, applying (with edited copy preserving original), restarting, regenerating, and undoing
    const originalHashBeforeEdit = sha256OfBytes(constructionBytes);
    const applied = await service.applyEdits({
      createEditedCopy: true,
      edits: [{ cellRef: "B2", sheetName: "Cost Report", value: 48000 }],
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
      sourceFileId: "file-const-1",
    });
    assert.equal(applied.currentRevision, 2);
    assert.ok(applied.metrics.some((m) => m.numericValue === 147700));
    assert.ok(applied.compare);
    assert.equal(
      applied.dependencies.some((d) => d.kind === "deliverable" && d.stale),
      true,
    );
    // Original source file bytes preserved; edited copy added alongside it
    assert.equal(applied.sources.length, 2);
    assert.equal(
      host.adapter.readFileBytes("proj-construction", "file-const-1")?.sha256,
      originalHashBeforeEdit,
    );

    // Simulate closing and reopening the application with a brand-new WorkStudioServiceV1 instance
    service = new WorkStudioServiceV1({
      adapter: host.adapter,
      now: () => "2026-12-16T10:20:00.000Z",
      storageDirectory: storageDir,
    });
    const reopened = await service.loadProject({
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
    });
    assert.equal(reopened.currentRevision, 2);
    assert.ok(reopened.metrics.some((m) => m.numericValue === 147700));

    // Regenerate updates deliverables to rev 2 and clears stale
    const regenerated = await service.regenerateDeliverables({
      formats: ["pdf", "xml"],
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
      sourceFileId: "file-const-1",
    });
    assert.equal(regenerated.publishedRevision, 2);
    assert.equal(
      regenerated.dependencies
        .filter((d) => d.kind === "deliverable")
        .every((d) => !d.stale || d.revisionId === 2),
      true,
    );

    // Undo restores baseline values (141,700 total budget)
    const undone = await service.undoRevision({
      projectId: "proj-construction",
      projectName: "Bridgewater Hall",
      sourceFileId: "file-const-1",
    });
    assert.equal(undone.currentRevision, 1);
    assert.ok(undone.metrics.some((m) => m.numericValue === 141700));

    // 9. Source file modified externally during editing triggers conflict detection & safe reload
    const modifiedRetailBytes = (
      await officeWriter.buildOfficeFile({
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["SKU", "Stock Units", "Unit Price ($)", "Valuation ($)"],
            name: "Inventory",
            rows: [
              ["SKU-101 Espresso", 220, 24.5, "=B2*C2"],
              ["Total", "=SUM(B2:B2)", "", "=SUM(D2:D2)"],
            ],
          },
        ],
        title: "Retail Stock Q4 Updated",
      })
    ).bytes;
    host.replaceBytesExternally(
      "proj-retail",
      "file-retail-1",
      modifiedRetailBytes,
    );
    const conflictState = await service.loadProject({
      projectId: "proj-retail",
      projectName: "Northside Roasters",
    });
    assert.equal(conflictState.sourceModifiedExternally, true);
    assert.ok(conflictState.conflictMessage);
    await assert.rejects(
      () =>
        service.applyEdits({
          edits: [{ cellRef: "B2", sheetName: "Inventory", value: 199 }],
          projectId: "proj-retail",
          projectName: "Northside Roasters",
          sourceFileId: "file-retail-1",
        }),
      WorkStudioConflictError,
    );
    const reloadedRetail = await service.reloadFromSource({
      projectId: "proj-retail",
      projectName: "Northside Roasters",
      sourceFileId: "file-retail-1",
    });
    assert.equal(reloadedRetail.sourceModifiedExternally, false);
    assert.ok(reloadedRetail.metrics.some((m) => m.numericValue === 220));

    // 10. Project with no spreadsheet (documents only)
    host.addFile(
      "proj-docs-only",
      "file-doc-1",
      "Planning-Brief.txt",
      "text/plain",
      Buffer.from("Planning notes without tabular spreadsheets.", "utf8"),
    );
    host.addArtifact("proj-docs-only", {
      artifactId: "art-doc-1",
      createdAt: "2026-12-16T09:30:00.000Z",
      format: "docx",
      projectId: "proj-docs-only",
      title: "Client Memorandum",
    });
    const docsOnlyState = await service.loadProject({
      projectId: "proj-docs-only",
      projectName: "Advisory Engagement",
    });
    assert.equal(docsOnlyState.empty, false);
    assert.equal(docsOnlyState.hasSpreadsheet, false);
    assert.equal(docsOnlyState.nonSpreadsheetFiles.length, 1);
    assert.equal(docsOnlyState.editableControls.length, 0);
    assertNoPilotStrings(docsOnlyState);
  } finally {
    rmSync(storageDir, { force: true, recursive: true });
  }
});

test("Wave 3: Work Studio Undo and Redo are scoped to the active file and preserve other files' revisions", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "teyrin-ws-perfile-"));
  try {
    const host = createInMemoryHost();
    const buildSheet = async (title: string, amount: number) =>
      (
        await officeWriter.buildOfficeFile({
          kind: "spreadsheet",
          sheets: [
            {
              columns: ["Item", "Amount (£)"],
              name: "Sheet1",
              rows: [
                ["Alpha", amount],
                ["Total", "=SUM(B2:B2)"],
              ],
            },
          ],
          title,
        })
      ).bytes;
    host.addFile(
      "proj-two",
      "file-a",
      "QuoteA.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      await buildSheet("Quote A", 100),
    );
    host.addFile(
      "proj-two",
      "file-b",
      "QuoteB.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      await buildSheet("Quote B", 500),
    );
    const service = new WorkStudioServiceV1({
      adapter: host.adapter,
      storageDirectory: storageDir,
    });
    await service.applyEdits({
      edits: [{ cellRef: "B2", sheetName: "Sheet1", value: 150 }],
      projectId: "proj-two",
      sourceFileId: "file-a",
    });
    await service.applyEdits({
      edits: [{ cellRef: "B2", sheetName: "Sheet1", value: 650 }],
      projectId: "proj-two",
      sourceFileId: "file-b",
    });

    // Undo File A ONLY -> File A returns to 100, File B stays at 650!
    const afterUndoA = await service.undoRevision({
      projectId: "proj-two",
      sourceFileId: "file-a",
    });
    assert.ok(afterUndoA.metrics.some((m) => m.numericValue === 100));
    const fileBAfterUndoA = await service.loadProject({
      projectId: "proj-two",
      sourceFileId: "file-b",
    });
    assert.ok(fileBAfterUndoA.metrics.some((m) => m.numericValue === 650));

    // Redo File A -> File A returns to 150 while File B remains 650!
    const afterRedoA = await service.redoRevision({
      projectId: "proj-two",
      sourceFileId: "file-a",
    });
    assert.ok(afterRedoA.metrics.some((m) => m.numericValue === 150));
    const fileBAfterRedoA = await service.loadProject({
      projectId: "proj-two",
      sourceFileId: "file-b",
    });
    assert.ok(fileBAfterRedoA.metrics.some((m) => m.numericValue === 650));
  } finally {
    rmSync(storageDir, { force: true, recursive: true });
  }
});
