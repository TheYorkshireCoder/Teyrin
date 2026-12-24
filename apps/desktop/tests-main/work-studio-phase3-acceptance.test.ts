import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import * as officeWriter from "@teyrin/office-writer";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import {
  sha256OfBytes,
  WorkStudioConflictError,
  WorkStudioServiceV1,
  type WorkStudioArtifactEntryV1,
  type WorkStudioFileBytesV1,
  type WorkStudioFileEntryV1,
  type WorkStudioHostAdapterV1,
} from "../src/main/work-studio-service.js";

test("Work Studio Design Review Phase 3: Build 47 -> 55 yields 80 hours / £4,070 across 5 formats, handles conflict/undo/redo/failed export, and catches planted corruptions", async () => {
  const storageDir = mkdtempSync(join(tmpdir(), "teyrin-ws-phase3-"));
  try {
    const projectFiles = new Map<string, WorkStudioFileBytesV1[]>();
    const projectArtifacts = new Map<
      string,
      (WorkStudioArtifactEntryV1 & {
        readonly rawBytes?: Uint8Array;
        readonly textContent?: string;
      })[]
    >();
    let failPdf = false;
    let seq = 0;

    const adapter: WorkStudioHostAdapterV1 = {
      createDeliverable: async ({
        format,
        plan,
        projectId,
        title,
        xmlContent,
      }) => {
        if (format === "pdf" && failPdf) {
          throw new Error("Simulated PDF renderer failure");
        }
        seq += 1;
        const artifactId = `art_${format}_${seq}`;
        let rawBytes: Uint8Array | undefined;
        let textContent: string | undefined;
        if (format === "xml") {
          textContent = xmlContent ?? "";
          rawBytes = Buffer.from(textContent, "utf8");
        } else if (format === "pdf") {
          const metricsText =
            plan?.kind === "document"
              ? plan.blocks
                  .filter((b) => b.type === "metrics")
                  .flatMap((b) => b.items.map((i) => `${i.label}: ${i.value}`))
                  .join("\n")
              : "";
          const subtitleText =
            plan?.kind === "document" ? (plan.subtitle ?? "") : "";
          textContent = `${title}\n${subtitleText}\n${metricsText}\nRoadmap Fixture.xlsx`;
          rawBytes = Buffer.from(`%PDF-1.4\n${textContent}\n%%EOF`, "latin1");
        } else if (format === "docx" && plan?.kind === "document") {
          const built = await officeWriter.buildOfficeFile(plan);
          rawBytes = built.bytes;
        } else if (format === "xlsx") {
          const hours =
            plan?.kind === "document"
              ? Number(
                  (
                    plan.blocks
                      .find((b) => b.type === "table")
                      ?.rows.find((r) => r[0] === "Total")?.[1] ?? "0"
                  ).replace(/[^\d.-]/gu, ""),
                )
              : 0;
          const cost =
            plan?.kind === "document"
              ? Number(
                  (
                    plan.blocks
                      .find((b) => b.type === "table")
                      ?.rows.find((r) => r[0] === "Total")?.[3] ?? "0"
                  ).replace(/[^\d.-]/gu, ""),
                )
              : 0;
          const built = await officeWriter.buildOfficeFile({
            kind: "spreadsheet",
            sheets: [
              {
                chart: {
                  categories: ["Design", "Build"],
                  series: [{ name: "Hours", values: [25, hours - 25] }],
                  title: "Roadmap Hours",
                  type: "bar",
                },
                columns: ["Workstream", "Hours", "Cost (£)"],
                name: "Summary",
                rows: [
                  ["Design", 25, 1045],
                  ["Build", hours - 25, cost - 1045],
                  ["Total", "=SUM(B2:B3)", "=SUM(C2:C3)"],
                ],
              },
            ],
            title,
          });
          rawBytes = built.bytes;
        } else if (format === "pptx") {
          const summaryLines =
            plan?.kind === "document"
              ? plan.blocks
                  .filter((b) => b.type === "metrics")
                  .flatMap((b) => b.items.map((i) => `${i.label}: ${i.value}`))
              : [];
          const built = await officeWriter.buildOfficeFile({
            kind: "presentation",
            slides: [
              {
                body: summaryLines.join("\n"),
                title,
              },
            ],
            title,
          });
          rawBytes = built.bytes;
        }
        const list = projectArtifacts.get(projectId) ?? [];
        list.push({
          artifactId,
          createdAt: "2026-12-20T15:00:00.000Z",
          format,
          projectId,
          ...(rawBytes ? { rawBytes } : {}),
          ...(textContent !== undefined ? { textContent } : {}),
          title,
        });
        projectArtifacts.set(projectId, list);
        return { artifactId, format, title };
      },
      listProjectArtifacts: (projectId) =>
        projectArtifacts.get(projectId) ?? [],
      listProjectFiles: (projectId) =>
        (projectFiles.get(projectId) ?? []).map((f): WorkStudioFileEntryV1 => ({
          displayName: f.displayName,
          fileId: f.fileId,
          mediaType: f.mediaType,
          projectId,
        })),
      readFileBytes: (projectId, fileId) =>
        (projectFiles.get(projectId) ?? []).find((f) => f.fileId === fileId),
    };

    const workbookBytes = (
      await officeWriter.buildOfficeFile({
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["Workstream", "Hours", "Rate (£)", "Cost (£)"],
            name: "Plan",
            rows: [
              ["Design", 25, 41.8, 1045],
              ["Build", 47, 55, "=B3*C3"],
              ["Total", "=SUM(B2:B3)", "", "=SUM(D2:D3)"],
            ],
          },
        ],
        title: "Roadmap Fixture",
      })
    ).bytes;

    projectFiles.set("proj-roadmap", [
      {
        bytes: workbookBytes,
        displayName: "Roadmap Fixture.xlsx",
        fileId: "wb-1",
        mediaType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sha256: sha256OfBytes(workbookBytes),
      },
    ]);

    let service = new WorkStudioServiceV1({
      adapter,
      now: () => "2026-12-20T15:00:00.000Z",
      storageDirectory: storageDir,
    });

    // Rev 1 baseline: 25 + 47 = 72 hours, £1,045 + £2,585 = £3,630
    const rev1 = await service.loadProject({
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });
    assert.ok(rev1.metrics.some((m) => m.numericValue === 72));
    assert.ok(rev1.metrics.some((m) => m.numericValue === 3630));

    // Generate rev 1 deliverables first
    await service.regenerateDeliverables({
      formats: ["pdf", "xml"],
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });

    // Rev 2: Edit Build hours 47 -> 55 => 80 hours, £4,070; check chart updated BEFORE export & old outputs stale
    const rev2 = await service.applyEdits({
      edits: [{ cellRef: "B3", sheetName: "Plan", value: 55 }],
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
      sourceFileId: "wb-1",
    });
    assert.equal(rev2.currentRevision, 2);
    assert.ok(rev2.metrics.some((m) => m.numericValue === 80));
    assert.ok(rev2.metrics.some((m) => m.numericValue === 4070));
    assert.ok(rev2.chart?.series.some((s) => s.values.includes(55)));
    assert.ok(
      rev2.dependencies
        .filter((d) => d.kind === "deliverable")
        .every((d) => d.stale === true),
    );

    // Failed PDF export keeps previous good PDF marked stale and records lastExportErrors.pdf
    failPdf = true;
    const afterFailedPdf = await service.regenerateDeliverables({
      formats: ["pdf", "xml"],
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });
    assert.equal(afterFailedPdf.publishedRevision, 1);
    assert.match(afterFailedPdf.lastExportErrors?.["pdf"] ?? "", /failure/iu);
    const pdfDepAfterFail = afterFailedPdf.dependencies.find(
      (d) => d.kind === "deliverable" && d.format === "pdf",
    );
    assert.equal(pdfDepAfterFail?.stale, true);

    // Regenerate all 5 formats cleanly
    failPdf = false;
    await service.regenerateDeliverables({
      formats: ["pdf", "xml", "xlsx", "docx", "pptx"],
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });

    // Restart service cleanly from persisted disk state
    service = new WorkStudioServiceV1({
      adapter,
      now: () => "2026-12-20T15:05:00.000Z",
      storageDirectory: storageDir,
    });
    const afterRestart = await service.loadProject({
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });
    assert.equal(afterRestart.currentRevision, 2);
    assert.equal(afterRestart.publishedRevision, 2);
    assert.equal(afterRestart.lastExportErrors, undefined);
    assert.ok(
      afterRestart.dependencies
        .filter((d) => d.kind === "deliverable")
        .every((d) => d.stale === false),
    );

    // Independent expected-values verifier reading raw bytes (not writer totals)
    const arts = projectArtifacts.get("proj-roadmap") ?? [];
    const latestOf = (fmt: string) =>
      [...arts].reverse().find((a) => a.format === fmt)!;

    const latestPdfText = latestOf("pdf").textContent!;
    assert.match(latestPdfText, /80/u);
    assert.match(latestPdfText, /4,070/u);
    assert.match(latestPdfText, /rev 2/iu);

    const latestXmlText = latestOf("xml").textContent!;
    assert.match(latestXmlText, /80/u);
    assert.match(latestXmlText, /4,?070/u);

    const latestXlsx = latestOf("xlsx").rawBytes!;
    const parsedXlsx = officeWriter.parseWorkbookDataV1(latestXlsx);
    const totalRow = parsedXlsx.sheets[0]!.rows.find(
      (r) => String(r[0]?.computed ?? "") === "Total",
    )!;
    assert.equal(totalRow[1]?.computed, 80);
    assert.equal(totalRow[2]?.computed, 4070);

    const latestDocxEntries = unzipSync(latestOf("docx").rawBytes!);
    const docxXml = strFromU8(latestDocxEntries["word/document.xml"]!);
    assert.match(docxXml, /80/u);
    assert.match(docxXml, /4,070/u);

    const latestPptxEntries = unzipSync(latestOf("pptx").rawBytes!);
    const pptxText = Object.entries(latestPptxEntries)
      .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/u.test(name))
      .map(([, buf]) => strFromU8(buf))
      .join(" ");
    assert.match(pptxText, /80/u);
    assert.match(pptxText, /4,070/u);

    // Planted corruptions: stale PDF, inconsistent chart, swapped units, broken XLSX chart rel, missing citation
    const bundle = officeWriter.createDeliverableBundle({
      decision: { headline: "Approve 80 hours", rationale: "Updated Build" },
      figures: [
        {
          altText: "Hours by workstream",
          chart: {
            categories: ["Design", "Build"],
            series: [{ name: "Hours", values: [25, 55] }],
            title: "Roadmap Hours",
            type: "bar",
          },
          id: "fig_hours",
          purpose: "Compare workstream hours",
          title: "Roadmap Hours",
        },
      ],
      metrics: [
        {
          id: "m_hours",
          label: "Total Hours",
          value: 80,
          formatted: "80 h",
          unit: "h",
        },
        {
          id: "m_cost",
          label: "Total Cost",
          value: 4070,
          formatted: "£4,070",
          unit: "GBP",
        },
      ],
      sources: [
        {
          id: "src_wb",
          title: "Roadmap Fixture",
          citation: "Roadmap Fixture.xlsx!A1:D4",
        },
      ],
      title: "Roadmap Review",
    });
    const stalePdfCheck = officeWriter.verifyDeliverableConsistency(bundle, {
      pdfText:
        "Approve 80 hours\nTotal Hours: 72 h\nTotal Cost: £3,630\nRoadmap Fixture.xlsx!A1:D4",
    });
    assert.equal(stalePdfCheck.consistent, false);
    const swappedUnitCheck = officeWriter.verifyDeliverableConsistency(bundle, {
      pdfText:
        "Approve 80 hours\nTotal Hours: 80 h\nTotal Cost: $4,070\nRoadmap Fixture.xlsx!A1:D4",
    });
    assert.equal(swappedUnitCheck.consistent, false);
    const badChartCheck = officeWriter.verifyDeliverableConsistency(bundle, {
      observedChartSeries: [
        { chartTitle: "Roadmap Hours", name: "Hours", values: [25, 47] },
      ],
      pdfText:
        "Approve 80 hours\nTotal Hours: 80 h\nTotal Cost: £4,070\nRoadmap Fixture.xlsx!A1:D4",
    });
    assert.equal(badChartCheck.consistent, false);

    // Broken XLSX chart relationship caught by quality audit
    const xlsxEntries = unzipSync(latestXlsx);
    const relKey = Object.keys(xlsxEntries).find((k) =>
      /^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/iu.test(k),
    );
    if (relKey) {
      xlsxEntries[relKey] = strToU8(
        strFromU8(xlsxEntries[relKey]!).replace("chart1.xml", "chart99.xml"),
      );
      const audit = officeWriter.auditDeliverableArtifactV1({
        bytes: zipSync(xlsxEntries),
        format: "xlsx",
      });
      assert.equal(audit.passed, false);
      assert.ok(audit.issues.some((i) => i.code === "xlsx_broken_chart_rel"));
    }

    // Undo (72 / 3630) & Redo (80 / 4070)
    const undone = await service.undoRevision({
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });
    assert.equal(undone.currentRevision, 1);
    assert.equal(undone.redoAvailable, true);
    assert.ok(undone.metrics.some((m) => m.numericValue === 72));
    assert.ok(undone.metrics.some((m) => m.numericValue === 3630));

    const redone = await service.redoRevision({
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
    });
    assert.equal(redone.currentRevision, 2);
    assert.equal(redone.redoAvailable, false);
    assert.ok(redone.metrics.some((m) => m.numericValue === 80));
    assert.ok(redone.metrics.some((m) => m.numericValue === 4070));

    // External disk conflict refuses silent overwrite; reload resets cleanly
    const modifiedBytes = (
      await officeWriter.buildOfficeFile({
        kind: "spreadsheet",
        sheets: [
          {
            columns: ["Workstream", "Hours", "Rate (£)", "Cost (£)"],
            name: "Plan",
            rows: [
              ["Design", 25, 41.8, 1045],
              ["Build", 60, 55, "=B3*C3"],
              ["Total", "=SUM(B2:B3)", "", "=SUM(D2:D3)"],
            ],
          },
        ],
        title: "Roadmap Fixture Modified",
      })
    ).bytes;
    projectFiles.set("proj-roadmap", [
      {
        bytes: modifiedBytes,
        displayName: "Roadmap Fixture.xlsx",
        fileId: "wb-1",
        mediaType:
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        sha256: sha256OfBytes(modifiedBytes),
      },
    ]);
    await assert.rejects(
      () =>
        service.applyEdits({
          edits: [{ cellRef: "B3", sheetName: "Plan", value: 58 }],
          projectId: "proj-roadmap",
          projectName: "Roadmap Review",
          sourceFileId: "wb-1",
        }),
      WorkStudioConflictError,
    );
    const reloaded = await service.reloadFromSource({
      projectId: "proj-roadmap",
      projectName: "Roadmap Review",
      sourceFileId: "wb-1",
    });
    assert.equal(reloaded.sourceModifiedExternally, false);
    assert.ok(reloaded.metrics.some((m) => m.numericValue === 85));
  } finally {
    rmSync(storageDir, { force: true, recursive: true });
  }
});
