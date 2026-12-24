import { fitInside } from "./image-size.js";
import PptxModule from "pptxgenjs";
import type * as PptxTypes from "pptxgenjs";

// The package types itself as CommonJS while Node loads its ES build, whose
// default export is the class itself.
const PptxGenJS = PptxModule as unknown as typeof PptxTypes.default.default;
type Deck = InstanceType<typeof PptxTypes.default.default>;
type Slide = PptxTypes.default.Slide;

import { inlineMarks } from "./docx.js";
import type {
  ChartPlanV1,
  DocumentBrandProfileV1,
  PresentationThemeV1,
  SlideComparisonColumnV1,
  SlideImageV1,
  SlideLayoutV1,
  SlideMetricCardV1,
  SlidePlanV1,
  TablePlanV1,
} from "./plan.js";

/*
 * A 16:9 deck from a plan: a themed cover slide, then one slide per plan slide
 * supporting curated themes (slate, midnight, forest, warm), structured slide
 * layouts (title, bullets, two_column, metric_cards, comparison, table, chart,
 * image), embedded PNG/JPEG images, native charts, tables and speaker notes.
 */

const WIDTH = 13.333;
const HEIGHT = 7.5;
const MARGIN = 0.6;
const CONTENT_TOP = 1.45;
const CONTENT_HEIGHT = HEIGHT - CONTENT_TOP - 0.5;

export interface PresentationPaletteV1 {
  readonly accent: string;
  readonly accentSoft: string;
  readonly background: string;
  readonly body: string;
  readonly cardBorder: string;
  readonly cardSurface: string;
  readonly chartColors: readonly string[];
  readonly coverBackground: string;
  readonly muted: string;
  readonly negative: string;
  readonly positive: string;
  readonly tableBorder: string;
  readonly tableHeaderText: string;
  readonly title: string;
}

export const PRESENTATION_THEMES: Record<
  PresentationThemeV1,
  PresentationPaletteV1
> = {
  forest: {
    accent: "1F6F54",
    accentSoft: "DCECE4",
    background: "F7FAF8",
    body: "1E3A2F",
    cardBorder: "BDD5C8",
    cardSurface: "ECF4EF",
    chartColors: [
      "1F6F54",
      "D97706",
      "3B82F6",
      "10B981",
      "6366F1",
      "84CC16",
      "0EA5E9",
      "78716C",
    ],
    coverBackground: "EDF5F0",
    muted: "4E6B5E",
    negative: "B91C1C",
    positive: "15803D",
    tableBorder: "C4D7CD",
    tableHeaderText: "FFFFFF",
    title: "14362B",
  },
  midnight: {
    accent: "38BDF8",
    accentSoft: "1E293B",
    background: "0F172A",
    body: "E2E8F0",
    cardBorder: "334155",
    cardSurface: "1E293B",
    chartColors: [
      "38BDF8",
      "F472B6",
      "34D399",
      "FBBF24",
      "A78BFA",
      "FB923C",
      "2DD4BF",
      "60A5FA",
    ],
    coverBackground: "0B1120",
    muted: "94A3B8",
    negative: "F87171",
    positive: "34D399",
    tableBorder: "334155",
    tableHeaderText: "0F172A",
    title: "F8FAFC",
  },
  slate: {
    accent: "2F5B8A",
    accentSoft: "E8EEF4",
    background: "FFFFFF",
    body: "1F2933",
    cardBorder: "CBD5E1",
    cardSurface: "F1F5F9",
    chartColors: [
      "2F5B8A",
      "E07A5F",
      "81B29A",
      "F2CC8F",
      "3D405B",
      "8E9AAF",
      "BC6C25",
      "457B9D",
    ],
    coverBackground: "F8FAFC",
    muted: "5B6670",
    negative: "B42318",
    positive: "1B7A4A",
    tableBorder: "C9D2DB",
    tableHeaderText: "FFFFFF",
    title: "1F2933",
  },
  warm: {
    accent: "B8502C",
    accentSoft: "F4E3D7",
    background: "FCF9F5",
    body: "3B2F2A",
    cardBorder: "DFCBB9",
    cardSurface: "F5ECE3",
    chartColors: [
      "B8502C",
      "2F5B8A",
      "C8963E",
      "4D7C5D",
      "7C4D6B",
      "D97757",
      "5C6B73",
      "A44A3F",
    ],
    coverBackground: "F6EFE6",
    muted: "75645B",
    negative: "B42318",
    positive: "2E7D32",
    tableBorder: "DBC8B8",
    tableHeaderText: "FFFFFF",
    title: "2D221E",
  },
};

export interface SlideBox {
  readonly h: number;
  readonly w: number;
  readonly x: number;
  readonly y: number;
}

export interface SlideLayoutPlacementV1 {
  readonly box: SlideBox;
  readonly half: boolean;
  readonly kind: string;
}

type Box = SlideBox;
type ContentPart = "body" | "bullets" | "chart" | "image" | "table";

function estimateBodyBandHeight(
  body: string,
  widthInches: number,
  maxH: number,
): number {
  const charsPerLine = Math.max(24, Math.floor(widthInches * 9.5));
  const lines = body
    .split(/\r?\n/u)
    .reduce(
      (sum, line) =>
        sum + Math.max(1, Math.ceil(line.trim().length / charsPerLine)),
      0,
    );
  const needed = lines * 0.34 + 0.28;
  const minH = Math.min(0.85, maxH * 0.48);
  return Math.max(minH, Math.min(maxH, needed));
}

function stackColumnParts(
  box: Box,
  kinds: readonly string[],
  plan: SlidePlanV1,
  half: boolean,
  gap = 0.22,
): SlideLayoutPlacementV1[] {
  if (kinds.length === 0) return [];
  if (kinds.length === 1) {
    return [{ box, half, kind: kinds[0]! }];
  }
  const available = Math.max(
    0.5 * kinds.length,
    box.h - gap * (kinds.length - 1),
  );
  if (kinds[0] === "body" || kinds[0] === "rightBody") {
    const bodyText =
      kinds[0] === "rightBody" ? (plan.rightBody ?? "") : (plan.body ?? "");
    const maxBodyH = Math.max(0.55, available - 0.65 * (kinds.length - 1));
    const bodyH = Math.min(
      maxBodyH,
      Math.max(0.55, estimateBodyBandHeight(bodyText, box.w, maxBodyH)),
    );
    const restCount = kinds.length - 1;
    const restEachH = (available - bodyH) / restCount;
    const placements: SlideLayoutPlacementV1[] = [
      {
        box: { h: bodyH, w: box.w, x: box.x, y: box.y },
        half,
        kind: kinds[0]!,
      },
    ];
    let cursorY = box.y + bodyH + gap;
    for (let i = 1; i < kinds.length; i += 1) {
      placements.push({
        box: { h: restEachH, w: box.w, x: box.x, y: cursorY },
        half,
        kind: kinds[i]!,
      });
      cursorY += restEachH + gap;
    }
    return placements;
  }
  const eachH = available / kinds.length;
  return kinds.map((kind, index) => ({
    box: { h: eachH, w: box.w, x: box.x, y: box.y + index * (eachH + gap) },
    half,
    kind,
  }));
}

function twoColumnGeometry(): {
  readonly leftBox: Box;
  readonly rightBox: Box;
} {
  const colW = (WIDTH - MARGIN * 3) / 2;
  return {
    leftBox: { h: CONTENT_HEIGHT, w: colW, x: MARGIN, y: CONTENT_TOP },
    rightBox: {
      h: CONTENT_HEIGHT,
      w: colW,
      x: MARGIN * 2 + colW,
      y: CONTENT_TOP,
    },
  };
}

function metricCardsLayoutGeometry(plan: SlidePlanV1): {
  readonly cardPlacements: readonly SlideLayoutPlacementV1[];
  readonly footerPlacements: readonly SlideLayoutPlacementV1[];
} {
  const cards = plan.metrics ?? [];
  const hasFooter = Boolean(plan.body || plan.bullets?.length);
  const fullWidth = WIDTH - MARGIN * 2;
  const twoRows = cards.length > 4;
  const gap = twoRows && hasFooter ? 0.2 : 0.28;
  const cols = twoRows ? 3 : Math.max(1, cards.length);
  const cardW = (fullWidth - gap * (cols - 1)) / cols;
  const cardH = twoRows ? (hasFooter ? 1.85 : 2.45) : hasFooter ? 2.65 : 3.4;
  const startY = twoRows ? CONTENT_TOP : hasFooter ? CONTENT_TOP : 2.0;

  const cardPlacements: SlideLayoutPlacementV1[] = cards.map((_, index) => {
    const row = twoRows ? Math.floor(index / cols) : 0;
    const col = twoRows ? index % cols : index;
    return {
      box: {
        h: cardH,
        w: cardW,
        x: MARGIN + col * (cardW + gap),
        y: startY + row * (cardH + gap),
      },
      half: cols > 1,
      kind: `metric_${index}`,
    };
  });

  if (!hasFooter) {
    return { cardPlacements, footerPlacements: [] };
  }

  const rowsUsed = twoRows ? 2 : 1;
  const cardsBottom = startY + rowsUsed * cardH + (rowsUsed - 1) * gap;
  const footerGap = twoRows ? 0.24 : 0.35;
  const footerY = cardsBottom + footerGap;
  const footerBox: Box = {
    h: Math.max(0.6, HEIGHT - 0.45 - footerY),
    w: fullWidth,
    x: MARGIN,
    y: footerY,
  };
  const footerKinds = [
    ...(plan.body ? ["body"] : []),
    ...(plan.bullets?.length ? ["bullets"] : []),
  ];
  const footerPlacements =
    footerKinds.length === 2
      ? [
          {
            box: {
              h: Math.max(0.55, Math.min(0.85, footerBox.h * 0.42)),
              w: footerBox.w,
              x: footerBox.x,
              y: footerBox.y,
            },
            half: false,
            kind: "body",
          },
          {
            box: {
              h: Math.max(
                0.55,
                footerBox.h -
                  Math.max(0.55, Math.min(0.85, footerBox.h * 0.42)) -
                  0.14,
              ),
              w: footerBox.w,
              x: footerBox.x,
              y:
                footerBox.y +
                Math.max(0.55, Math.min(0.85, footerBox.h * 0.42)) +
                0.14,
            },
            half: false,
            kind: "bullets",
          },
        ]
      : [{ box: footerBox, half: false, kind: footerKinds[0]! }];
  return { cardPlacements, footerPlacements };
}

function twoColumnContentPlacements(
  plan: SlidePlanV1,
  leftBox: Box,
  rightBox: Box,
): SlideLayoutPlacementV1[] {
  const hasExplicitRight = Boolean(plan.rightBody || plan.rightBullets?.length);
  if (hasExplicitRight) {
    const leftParts = collectParts(plan);
    const rightKinds = [
      ...(plan.rightBody ? ["rightBody"] : []),
      ...(plan.rightBullets?.length ? ["rightBullets"] : []),
    ];
    return [
      ...stackColumnParts(leftBox, leftParts, plan, true, 0.2),
      ...stackColumnParts(rightBox, rightKinds, plan, true, 0.2),
    ];
  }
  const parts = collectParts(plan);
  if (parts.length === 0) return [];
  if (parts.length === 1) {
    if (parts[0] === "bullets" && plan.bullets && plan.bullets.length >= 2) {
      return [
        { box: leftBox, half: true, kind: "bullets_left" },
        { box: rightBox, half: true, kind: "bullets_right" },
      ];
    }
    return [{ box: leftBox, half: true, kind: parts[0]! }];
  }
  if (parts.length === 2) {
    return [
      { box: leftBox, half: true, kind: parts[0]! },
      { box: rightBox, half: true, kind: parts[1]! },
    ];
  }
  // 3+ parts in two-column layout: stack earlier parts on the left, keep primary visual/last on the right.
  return [
    ...stackColumnParts(
      leftBox,
      parts.slice(0, parts.length - 1),
      plan,
      true,
      0.22,
    ),
    { box: rightBox, half: true, kind: parts[parts.length - 1]! },
  ];
}

function imageLayoutPlacements(plan: SlidePlanV1): SlideLayoutPlacementV1[] {
  const hasText = Boolean(plan.body || plan.bullets?.length);
  if (!hasText) {
    return [
      {
        box: {
          h: CONTENT_HEIGHT,
          w: WIDTH - MARGIN * 2,
          x: MARGIN,
          y: CONTENT_TOP,
        },
        half: false,
        kind: "image",
      },
    ];
  }
  const { leftBox, rightBox } = twoColumnGeometry();
  const textKinds = [
    ...(plan.body ? ["body"] : []),
    ...(plan.bullets?.length ? ["bullets"] : []),
  ];
  return [
    ...stackColumnParts(leftBox, textKinds, plan, true, 0.2),
    { box: rightBox, half: true, kind: "image" },
  ];
}

function defaultLayoutPlacements(plan: SlidePlanV1): SlideLayoutPlacementV1[] {
  const parts = collectParts(plan);
  if (parts.length === 0) return [];
  const fullW = WIDTH - MARGIN * 2;
  if (parts.length === 1) {
    return [
      {
        box: { h: CONTENT_HEIGHT, w: fullW, x: MARGIN, y: CONTENT_TOP },
        half: false,
        kind: parts[0]!,
      },
    ];
  }
  const colW = (WIDTH - MARGIN * 3) / 2;
  if (parts.length === 2) {
    return parts.map((part, index) => ({
      box: {
        h: CONTENT_HEIGHT,
        w: colW,
        x: MARGIN + index * (colW + MARGIN),
        y: CONTENT_TOP,
      },
      half: true,
      kind: part,
    }));
  }
  // 3+ parts: assign distinct non-overlapping regions.
  if (parts.includes("body")) {
    const bodyH = estimateBodyBandHeight(plan.body!, fullW, 1.45);
    const gapY = 0.25;
    const remY = CONTENT_TOP + bodyH + gapY;
    const remH = Math.max(1.2, HEIGHT - 0.5 - remY);
    const others = parts.filter((part) => part !== "body");
    const placements: SlideLayoutPlacementV1[] = [
      {
        box: { h: bodyH, w: fullW, x: MARGIN, y: CONTENT_TOP },
        half: false,
        kind: "body",
      },
    ];
    if (others.length === 2) {
      others.forEach((part, index) => {
        placements.push({
          box: {
            h: remH,
            w: colW,
            x: MARGIN + index * (colW + MARGIN),
            y: remY,
          },
          half: true,
          kind: part,
        });
      });
      return placements;
    }
    placements.push(
      {
        box: { h: remH, w: colW, x: MARGIN, y: remY },
        half: true,
        kind: others[0]!,
      },
      ...stackColumnParts(
        { h: remH, w: colW, x: MARGIN * 2 + colW, y: remY },
        others.slice(1),
        plan,
        true,
        0.2,
      ),
    );
    return placements;
  }
  // No body (e.g. bullets + table + chart): keep primary visual/table on the right, stack remaining on the left.
  const rightPart = parts.includes("chart")
    ? "chart"
    : parts.includes("table")
      ? "table"
      : parts[parts.length - 1]!;
  const leftParts = parts.filter((part) => part !== rightPart);
  return [
    ...stackColumnParts(
      { h: CONTENT_HEIGHT, w: colW, x: MARGIN, y: CONTENT_TOP },
      leftParts,
      plan,
      true,
      0.25,
    ),
    {
      box: { h: CONTENT_HEIGHT, w: colW, x: MARGIN * 2 + colW, y: CONTENT_TOP },
      half: true,
      kind: rightPart,
    },
  ];
}

/**
 * Computes deterministic, non-overlapping bounding boxes for all content blocks
 * rendered on a slide.
 */
export function computeSlideLayoutBoxes(
  plan: SlidePlanV1,
): readonly SlideLayoutPlacementV1[] {
  const layout = resolveLayout(plan);
  if (layout === "title") {
    const sub = plan.subtitle ?? plan.body;
    return [
      {
        box: { h: 1.4, w: WIDTH - MARGIN * 2, x: MARGIN, y: 2.55 },
        half: false,
        kind: "title",
      },
      ...(sub
        ? [
            {
              box: { h: 1.4, w: WIDTH - MARGIN * 2, x: MARGIN, y: 4.1 },
              half: false,
              kind: "subtitle",
            },
          ]
        : []),
    ];
  }
  if (layout === "metric_cards" && plan.metrics?.length) {
    const { cardPlacements, footerPlacements } =
      metricCardsLayoutGeometry(plan);
    return [...cardPlacements, ...footerPlacements];
  }
  if (layout === "comparison") {
    const gap = 0.45;
    const colW = (WIDTH - MARGIN * 2 - gap) / 2;
    const leftBox: Box = {
      h: CONTENT_HEIGHT,
      w: colW,
      x: MARGIN,
      y: CONTENT_TOP,
    };
    const rightBox: Box = {
      h: CONTENT_HEIGHT,
      w: colW,
      x: MARGIN + colW + gap,
      y: CONTENT_TOP,
    };
    if (plan.comparison) {
      return [
        { box: leftBox, half: true, kind: "comparison_left" },
        { box: rightBox, half: true, kind: "comparison_right" },
      ];
    }
    const inset = (box: Box): Box => ({
      h: box.h - 0.4,
      w: box.w - 0.44,
      x: box.x + 0.22,
      y: box.y + 0.2,
    });
    return twoColumnContentPlacements(plan, inset(leftBox), inset(rightBox));
  }
  if (layout === "two_column") {
    const { leftBox, rightBox } = twoColumnGeometry();
    return twoColumnContentPlacements(plan, leftBox, rightBox);
  }
  if (layout === "image" && plan.image) {
    return imageLayoutPlacements(plan);
  }
  if (
    (layout === "timeline" || layout === "process_flow") &&
    plan.steps?.length
  ) {
    return stepLayoutBoxes(plan.steps.length);
  }
  return defaultLayoutPlacements(plan);
}

function stepLayoutBoxes(count: number): SlideLayoutPlacementV1[] {
  const safeCount = Math.max(1, count);
  const cols = Math.min(4, safeCount);
  const rows = Math.ceil(safeCount / cols);
  const gapX = 0.3;
  const gapY = 0.28;
  const fullW = WIDTH - MARGIN * 2;
  const cardW = (fullW - gapX * (cols - 1)) / cols;
  const cardH = Math.min(2.6, (CONTENT_HEIGHT - gapY * (rows - 1)) / rows);
  const startY =
    rows === 1 ? CONTENT_TOP + (CONTENT_HEIGHT - cardH) / 2 : CONTENT_TOP;
  return Array.from({ length: safeCount }, (_, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    return {
      box: {
        h: cardH,
        w: cardW,
        x: MARGIN + col * (cardW + gapX),
        y: startY + row * (cardH + gapY),
      },
      half: cols > 1,
      kind: `step_${idx}`,
    };
  });
}

/** Splits dense bullet lists (> 7) and large tables (> 10 rows) into readable continuation slides. */
export function expandOvercrowdedSlidesV1(
  slides: readonly SlidePlanV1[],
): readonly SlidePlanV1[] {
  const expanded: SlidePlanV1[] = [];
  for (const slide of slides) {
    const tableRows = slide.table?.rows.length ?? 0;
    const bulletCount = slide.bullets?.length ?? 0;

    if (slide.table && tableRows > 10 && bulletCount === 0 && !slide.chart) {
      const chunkSize = 10;
      for (let i = 0; i < tableRows; i += chunkSize) {
        const chunk = slide.table.rows.slice(i, i + chunkSize);
        expanded.push({
          ...slide,
          ...(i > 0 ? { body: undefined } : {}),
          table: { columns: slide.table.columns, rows: chunk },
          title: i === 0 ? slide.title : `${slide.title} (cont.)`,
        });
      }
      continue;
    }

    if (
      slide.bullets &&
      bulletCount > 7 &&
      !slide.table &&
      !slide.chart &&
      !slide.rightBullets?.length
    ) {
      const chunkSize = 6;
      for (let i = 0; i < bulletCount; i += chunkSize) {
        const chunk = slide.bullets.slice(i, i + chunkSize);
        expanded.push({
          ...slide,
          ...(i > 0 ? { body: undefined } : {}),
          bullets: chunk,
          title: i === 0 ? slide.title : `${slide.title} (cont.)`,
        });
      }
      continue;
    }

    expanded.push(slide);
  }
  return expanded;
}

export function auditPresentationLayout(plan: {
  readonly slides: readonly SlidePlanV1[];
}): {
  readonly issues: readonly string[];
  readonly slideCount: number;
  readonly valid: boolean;
} {
  const expanded = expandOvercrowdedSlidesV1(plan.slides);
  const issues: string[] = [];
  expanded.forEach((slide, slideIdx) => {
    const boxes = computeSlideLayoutBoxes(slide);
    for (let i = 0; i < boxes.length; i += 1) {
      const a = boxes[i]!;
      if (
        a.box.x < -0.01 ||
        a.box.y < -0.01 ||
        a.box.x + a.box.w > WIDTH + 0.05 ||
        a.box.y + a.box.h > HEIGHT + 0.05
      ) {
        issues.push(
          `Slide ${slideIdx + 1} (${slide.title}) box ${a.kind} exceeds slide bounds.`,
        );
      }
      for (let j = i + 1; j < boxes.length; j += 1) {
        const b = boxes[j]!;
        const overlapX =
          a.box.x < b.box.x + b.box.w - 0.02 &&
          a.box.x + a.box.w > b.box.x + 0.02;
        const overlapY =
          a.box.y < b.box.y + b.box.h - 0.02 &&
          a.box.y + a.box.h > b.box.y + 0.02;
        if (overlapX && overlapY) {
          issues.push(
            `Slide ${slideIdx + 1} (${slide.title}) boxes ${a.kind} and ${b.kind} overlap.`,
          );
        }
      }
    }
  });
  return {
    issues,
    slideCount: expanded.length,
    valid: issues.length === 0,
  };
}

export async function buildPresentation(
  input: {
    readonly brandProfile?: DocumentBrandProfileV1;
    readonly slides: readonly SlidePlanV1[];
    readonly subtitle?: string;
    readonly theme?: PresentationThemeV1;
    readonly title: string;
  },
  includeCover = true,
): Promise<Uint8Array> {
  const basePalette = PRESENTATION_THEMES[input.theme ?? "slate"];
  const brandPrimary = input.brandProfile?.primaryColor
    ?.replace(/^#/u, "")
    .toUpperCase();
  const brandAccent = input.brandProfile?.accentColor
    ?.replace(/^#/u, "")
    .toUpperCase();
  const brandSurface = input.brandProfile?.surfaceColor
    ?.replace(/^#/u, "")
    .toUpperCase();
  const palette: PresentationPaletteV1 = input.brandProfile
    ? {
        ...basePalette,
        ...(brandAccent
          ? {
              accent: brandAccent,
              chartColors: [brandAccent, ...basePalette.chartColors.slice(1)],
            }
          : {}),
        ...(brandPrimary ? { title: brandPrimary } : {}),
        ...(brandSurface
          ? { accentSoft: brandSurface, cardSurface: brandSurface }
          : {}),
      }
    : basePalette;
  const headingFace = input.brandProfile?.headingFont ?? "Calibri";
  const bodyFace = input.brandProfile?.bodyFont ?? "Calibri";
  const deck = new PptxGenJS();
  deck.layout = "LAYOUT_WIDE";
  deck.title = input.title;
  deck.author = "Teyrin";
  deck.company = "";

  if (includeCover) {
    const cover = deck.addSlide();
    cover.background = { color: palette.coverBackground };
    cover.addShape("rect", {
      fill: { color: palette.accent },
      h: 0.18,
      w: WIDTH,
      x: 0,
      y: 0,
    });
    cover.addText(textRuns(input.title), {
      bold: true,
      color: palette.title,
      fit: "shrink",
      fontFace: headingFace,
      fontSize: 40,
      h: 1.6,
      valign: "bottom",
      w: WIDTH - MARGIN * 2,
      x: MARGIN,
      y: 2.2,
    });
    if (input.subtitle) {
      cover.addText(textRuns(input.subtitle), {
        color: palette.muted,
        fontFace: bodyFace,
        fontSize: 22,
        h: 1,
        valign: "top",
        w: WIDTH - MARGIN * 2,
        x: MARGIN,
        y: 3.9,
      });
    }
  }

  const slidesToRender = expandOvercrowdedSlidesV1(input.slides);
  for (const plan of slidesToRender) {
    const slide = deck.addSlide();
    slide.background = { color: palette.background };
    slide.addShape("rect", {
      fill: { color: palette.accent },
      h: 0.12,
      w: WIDTH,
      x: 0,
      y: 0,
    });
    const layout = resolveLayout(plan);
    if (layout === "title") {
      renderTitleSlide(slide, plan, palette);
    } else {
      slide.addText(textRuns(plan.title), {
        bold: true,
        color: palette.title,
        fit: "shrink",
        fontFace: headingFace,
        fontSize: 30,
        h: 0.9,
        valign: "middle",
        w: WIDTH - MARGIN * 2,
        x: MARGIN,
        y: 0.35,
      });
      if (layout === "metric_cards" && plan.metrics?.length) {
        renderMetricCardsLayout(slide, plan, palette);
      } else if (layout === "comparison") {
        renderComparisonLayout(deck, slide, plan, palette);
      } else if (layout === "two_column") {
        renderTwoColumnLayout(deck, slide, plan, palette);
      } else if (layout === "image" && plan.image) {
        renderImageLayout(slide, plan, palette);
      } else if (
        (layout === "timeline" || layout === "process_flow") &&
        plan.steps?.length
      ) {
        renderStepsLayout(slide, plan, palette);
      } else {
        renderDefaultLayout(deck, slide, plan, palette);
      }
    }
    if (plan.notes) slide.addNotes(plan.notes);
  }
  const written = await deck.write({
    compression: true,
    outputType: "uint8array",
  });
  return written as Uint8Array;
}

function resolveLayout(plan: SlidePlanV1): SlideLayoutV1 | "default" {
  if (plan.layout) return plan.layout;
  if (plan.steps?.length) return "process_flow";
  if (plan.metrics?.length) return "metric_cards";
  if (plan.comparison) return "comparison";
  if (plan.rightBody || plan.rightBullets?.length) return "two_column";
  if (
    plan.image &&
    !plan.body &&
    !plan.bullets?.length &&
    !plan.table &&
    !plan.chart
  )
    return "image";
  return "default";
}

function renderStepsLayout(
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const steps = plan.steps ?? [];
  const placements = stepLayoutBoxes(steps.length);
  const cols = Math.min(4, Math.max(1, steps.length));
  steps.forEach((step, idx) => {
    const placement = placements[idx];
    if (!placement) return;
    const { box } = placement;
    slide.addShape("roundRect", {
      fill: { color: palette.cardSurface },
      h: box.h,
      line: { color: palette.accent, pt: 1.25 },
      rectRadius: 0.08,
      w: box.w,
      x: box.x,
      y: box.y,
    });
    slide.addText(textRuns(`${idx + 1}. ${step.label}`), {
      bold: true,
      color: palette.title,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: 15,
      h: 0.55,
      valign: "top",
      w: box.w - 0.3,
      x: box.x + 0.15,
      y: box.y + 0.14,
    });
    if (step.date) {
      slide.addText(textRuns(step.date), {
        bold: true,
        color: palette.accent,
        fit: "shrink",
        fontFace: "Calibri",
        fontSize: 11,
        h: 0.32,
        valign: "top",
        w: box.w - 0.3,
        x: box.x + 0.15,
        y: box.y + 0.72,
      });
    }
    if (step.detail) {
      slide.addText(textRuns(step.detail), {
        color: palette.body,
        fit: "shrink",
        fontFace: "Calibri",
        fontSize: 12,
        h: Math.max(0.5, box.h - (step.date ? 1.15 : 0.85)),
        valign: "top",
        w: box.w - 0.3,
        x: box.x + 0.15,
        y: box.y + (step.date ? 1.06 : 0.76),
      });
    }
    if (idx < steps.length - 1 && idx % cols < cols - 1) {
      slide.addShape("rightArrow", {
        fill: { color: palette.accent },
        h: 0.22,
        w: 0.24,
        x: box.x + box.w + 0.03,
        y: box.y + box.h / 2 - 0.11,
      });
    }
  });
}

function renderTitleSlide(
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  slide.addShape("rect", {
    fill: { color: palette.accent },
    h: 0.08,
    w: 1.6,
    x: MARGIN,
    y: 2.35,
  });
  slide.addText(textRuns(plan.title), {
    bold: true,
    color: palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: 38,
    h: 1.4,
    valign: "bottom",
    w: WIDTH - MARGIN * 2,
    x: MARGIN,
    y: 2.55,
  });
  const sub = plan.subtitle ?? plan.body;
  if (sub) {
    slide.addText(textRuns(sub), {
      color: palette.muted,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: 20,
      h: 1.4,
      valign: "top",
      w: WIDTH - MARGIN * 2,
      x: MARGIN,
      y: 4.1,
    });
  }
}

function renderMetricCardsLayout(
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const cards = plan.metrics ?? [];
  const { cardPlacements, footerPlacements } = metricCardsLayoutGeometry(plan);
  cards.forEach((card, index) => {
    const placement = cardPlacements[index];
    if (placement) {
      renderMetricCard(slide, card, placement.box, palette);
    }
  });
  for (const placement of footerPlacements) {
    if (placement.kind === "bullets" && plan.bullets?.length) {
      addBullets(slide, plan.bullets, placement.box, false, palette);
    } else if (placement.kind === "body" && plan.body) {
      addBodyText(slide, plan.body, placement.box, false, palette);
    }
  }
}

function renderMetricCard(
  slide: Slide,
  card: SlideMetricCardV1,
  box: Box,
  palette: PresentationPaletteV1,
): void {
  slide.addShape("roundRect", {
    fill: { color: palette.cardSurface },
    h: box.h,
    line: { color: palette.cardBorder, pt: 1 },
    rectRadius: 0.08,
    w: box.w,
    x: box.x,
    y: box.y,
  });
  slide.addShape("rect", {
    fill: { color: palette.accent },
    h: 0.08,
    w: box.w - 0.32,
    x: box.x + 0.16,
    y: box.y + 0.14,
  });
  const pad = 0.22;
  const innerW = box.w - pad * 2;
  const valueFont = box.w < 3.2 ? 26 : 32;
  const compact = box.h < 2.1;
  const valueH = Math.min(1.05, box.h * (compact && card.delta ? 0.36 : 0.42));
  const labelY = box.y + 0.32 + valueH + (compact ? 0.04 : 0.06);
  const deltaH = compact ? 0.36 : 0.42;
  const deltaOffset = compact ? 0.46 : 0.56;
  const maxLabelBottom = card.delta
    ? box.y + box.h - deltaOffset - 0.04
    : box.y + box.h - 0.16;
  const labelH = Math.max(
    0.3,
    Math.min(0.75, box.h * 0.28, maxLabelBottom - labelY),
  );
  slide.addText(textRuns(card.value), {
    bold: true,
    color: palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: valueFont,
    h: valueH,
    valign: "bottom",
    w: innerW,
    x: box.x + pad,
    y: box.y + 0.32,
  });
  slide.addText(textRuns(card.label), {
    color: palette.muted,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: compact ? 12 : 14,
    h: labelH,
    valign: "top",
    w: innerW,
    x: box.x + pad,
    y: labelY,
  });
  if (card.delta) {
    const trimmed = card.delta.trim();
    const deltaColor =
      trimmed.startsWith("+") || trimmed.startsWith("↑")
        ? palette.positive
        : trimmed.startsWith("-") || trimmed.startsWith("↓")
          ? palette.negative
          : palette.accent;
    slide.addText(textRuns(card.delta), {
      bold: true,
      color: deltaColor,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: compact ? 12 : 13,
      h: deltaH,
      valign: "bottom",
      w: innerW,
      x: box.x + pad,
      y: box.y + box.h - deltaOffset,
    });
  }
}

function renderComparisonLayout(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const gap = 0.45;
  const colW = (WIDTH - MARGIN * 2 - gap) / 2;
  const leftBox: Box = {
    h: CONTENT_HEIGHT,
    w: colW,
    x: MARGIN,
    y: CONTENT_TOP,
  };
  const rightBox: Box = {
    h: CONTENT_HEIGHT,
    w: colW,
    x: MARGIN + colW + gap,
    y: CONTENT_TOP,
  };
  if (plan.comparison) {
    renderComparisonCard(slide, plan.comparison.left, leftBox, true, palette);
    renderComparisonCard(
      slide,
      plan.comparison.right,
      rightBox,
      false,
      palette,
    );
    return;
  }
  // Graceful fallback when comparison layout is requested without comparison object
  const drawCard = (box: Box) =>
    slide.addShape("roundRect", {
      fill: { color: palette.cardSurface },
      h: box.h,
      line: { color: palette.cardBorder, pt: 1 },
      rectRadius: 0.08,
      w: box.w,
      x: box.x,
      y: box.y,
    });
  drawCard(leftBox);
  drawCard(rightBox);
  const inset = (box: Box): Box => ({
    h: box.h - 0.4,
    w: box.w - 0.44,
    x: box.x + 0.22,
    y: box.y + 0.2,
  });
  renderTwoColumnContent(
    deck,
    slide,
    plan,
    inset(leftBox),
    inset(rightBox),
    palette,
  );
}

function renderComparisonCard(
  slide: Slide,
  column: SlideComparisonColumnV1,
  box: Box,
  primary: boolean,
  palette: PresentationPaletteV1,
): void {
  slide.addShape("roundRect", {
    fill: { color: palette.cardSurface },
    h: box.h,
    line: { color: palette.cardBorder, pt: 1 },
    rectRadius: 0.08,
    w: box.w,
    x: box.x,
    y: box.y,
  });
  const headerH = 0.62;
  slide.addShape("rect", {
    fill: { color: primary ? palette.accent : palette.accentSoft },
    h: headerH,
    w: box.w,
    x: box.x,
    y: box.y,
  });
  slide.addText(textRuns(column.heading), {
    bold: true,
    color: primary ? palette.tableHeaderText : palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: 18,
    h: headerH,
    valign: "middle",
    w: box.w - 0.4,
    x: box.x + 0.2,
    y: box.y,
  });
  let cursorY = box.y + headerH + 0.22;
  const innerW = box.w - 0.44;
  const remainingH = () => Math.max(0.5, box.y + box.h - cursorY - 0.22);
  if (column.body) {
    const bodyH = column.bullets?.length
      ? Math.min(1.4, remainingH() * 0.35)
      : remainingH();
    addBodyText(
      slide,
      column.body,
      { h: bodyH, w: innerW, x: box.x + 0.22, y: cursorY },
      true,
      palette,
    );
    cursorY += bodyH + 0.16;
  }
  if (column.bullets?.length) {
    addBullets(
      slide,
      column.bullets,
      { h: remainingH(), w: innerW, x: box.x + 0.22, y: cursorY },
      true,
      palette,
    );
  }
}

function renderTwoColumnLayout(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const colW = (WIDTH - MARGIN * 3) / 2;
  const leftBox: Box = {
    h: CONTENT_HEIGHT,
    w: colW,
    x: MARGIN,
    y: CONTENT_TOP,
  };
  const rightBox: Box = {
    h: CONTENT_HEIGHT,
    w: colW,
    x: MARGIN * 2 + colW,
    y: CONTENT_TOP,
  };
  slide.addShape("rect", {
    fill: { color: palette.cardBorder },
    h: CONTENT_HEIGHT - 0.2,
    w: 0.02,
    x: MARGIN + colW + MARGIN / 2 - 0.01,
    y: CONTENT_TOP + 0.1,
  });
  renderTwoColumnContent(deck, slide, plan, leftBox, rightBox, palette);
}

function renderTwoColumnContent(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  leftBox: Box,
  rightBox: Box,
  palette: PresentationPaletteV1,
): void {
  const placements = twoColumnContentPlacements(plan, leftBox, rightBox);
  for (const placement of placements) {
    if (placement.kind === "rightBody" && plan.rightBody) {
      addBodyText(slide, plan.rightBody, placement.box, true, palette);
    } else if (placement.kind === "rightBullets" && plan.rightBullets?.length) {
      addBullets(slide, plan.rightBullets, placement.box, true, palette);
    } else if (placement.kind === "bullets_left" && plan.bullets?.length) {
      const mid = Math.ceil(plan.bullets.length / 2);
      addBullets(
        slide,
        plan.bullets.slice(0, mid),
        placement.box,
        true,
        palette,
      );
    } else if (placement.kind === "bullets_right" && plan.bullets?.length) {
      const mid = Math.ceil(plan.bullets.length / 2);
      addBullets(slide, plan.bullets.slice(mid), placement.box, true, palette);
    } else {
      renderPart(
        deck,
        slide,
        plan,
        placement.kind as ContentPart,
        placement.box,
        placement.half,
        palette,
      );
    }
  }
}

function renderImageLayout(
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const img = plan.image!;
  const placements = imageLayoutPlacements(plan);
  for (const placement of placements) {
    if (placement.kind === "body" && plan.body) {
      addBodyText(slide, plan.body, placement.box, placement.half, palette);
    } else if (placement.kind === "bullets" && plan.bullets?.length) {
      addBullets(slide, plan.bullets, placement.box, placement.half, palette);
    } else if (placement.kind === "image") {
      addSlideImage(slide, img, placement.box, palette);
    }
  }
}

function renderDefaultLayout(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const placements = defaultLayoutPlacements(plan);
  for (const placement of placements) {
    renderPart(
      deck,
      slide,
      plan,
      placement.kind as ContentPart,
      placement.box,
      placement.half,
      palette,
    );
  }
}

function collectParts(plan: SlidePlanV1): ContentPart[] {
  const parts: ContentPart[] = [];
  if (plan.body) parts.push("body");
  if (plan.bullets?.length) parts.push("bullets");
  if (plan.table) parts.push("table");
  if (plan.chart) parts.push("chart");
  if (plan.image) parts.push("image");
  return parts;
}

function renderPart(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  part: ContentPart,
  box: Box,
  half: boolean,
  palette: PresentationPaletteV1,
): void {
  if (part === "body") {
    addBodyText(slide, plan.body!, box, half, palette);
  } else if (part === "bullets") {
    addBullets(slide, plan.bullets!, box, half, palette);
  } else if (part === "table") {
    addTable(slide, plan.table!, box, palette);
  } else if (part === "chart") {
    addChart(deck, slide, plan.chart!, box, palette);
  } else {
    addSlideImage(slide, plan.image!, box, palette);
  }
}

function addBodyText(
  slide: Slide,
  body: string,
  box: Box,
  half: boolean,
  palette: PresentationPaletteV1,
): void {
  slide.addText(textRuns(body), {
    ...box,
    color: palette.body,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: sizeFor(body.length, half),
    valign: "top",
  });
}

function addBullets(
  slide: Slide,
  bullets: readonly string[],
  box: Box,
  half: boolean,
  palette: PresentationPaletteV1,
): void {
  slide.addText(
    bullets.flatMap((bullet, bulletIndex) =>
      textRuns(bullet).map((run, runIndex, all) => ({
        options: {
          ...run.options,
          ...(runIndex === 0 ? { bullet: { indent: 18 } } : {}),
          ...(runIndex === all.length - 1 && bulletIndex < bullets.length - 1
            ? { breakLine: true }
            : {}),
          paraSpaceAfter: 8,
        },
        text: run.text,
      })),
    ),
    {
      ...box,
      color: palette.body,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: sizeFor(bullets.join(" ").length, half),
      valign: "top",
    },
  );
}

function addSlideImage(
  slide: Slide,
  image: SlideImageV1,
  box: Box,
  palette: PresentationPaletteV1,
): void {
  const data =
    image.dataUrl ??
    `data:${image.mediaType ?? "image/png"};base64,${image.base64 ?? ""}`;
  const captionH = image.caption ? 0.45 : 0;
  const imgH = Math.max(1, box.h - captionH - (image.caption ? 0.1 : 0));
  const size = fitInside(
    Buffer.from(data.slice(data.indexOf(",") + 1), "base64"),
    { height: imgH, width: box.w },
  );
  slide.addImage({
    ...(image.caption ? { altText: image.caption } : {}),
    data,
    h: size.height,
    w: size.width,
    x: box.x + (box.w - size.width) / 2,
    y: box.y + (imgH - size.height) / 2,
  });
  if (image.caption) {
    slide.addText(textRuns(image.caption), {
      align: "center",
      color: palette.muted,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: 12,
      h: captionH,
      italic: true,
      valign: "top",
      w: box.w,
      x: box.x,
      y: box.y + imgH + 0.1,
    });
  }
}

function sizeFor(characters: number, half: boolean): number {
  const budget = half ? characters * 2 : characters;
  return budget > 900 ? 12 : budget > 600 ? 14 : budget > 350 ? 16 : 18;
}

function textRuns(
  text: string,
): { options: Record<string, unknown>; text: string }[] {
  return inlineMarks(text).map((piece) => ({
    options: {
      ...(piece.bold ? { bold: true } : {}),
      ...(piece.italic ? { italic: true } : {}),
    },
    text: piece.text,
  }));
}

function addTable(
  slide: Slide,
  table: TablePlanV1,
  box: Box,
  palette: PresentationPaletteV1,
): void {
  const fontSize =
    table.rows.length > 12 ? 10 : table.rows.length > 7 ? 12 : 14;
  slide.addTable(
    [
      table.columns.map((column) => ({
        options: {
          bold: true,
          color: palette.tableHeaderText,
          fill: { color: palette.accent },
        },
        text: column,
      })),
      ...table.rows.map((row, rowIndex) =>
        row.map((cell) => ({
          options: {
            color: palette.body,
            fill: {
              color:
                rowIndex % 2 === 1 ? palette.cardSurface : palette.background,
            },
          },
          text: cell,
        })),
      ),
    ],
    {
      autoPage: false,
      border: { color: palette.tableBorder, pt: 0.75, type: "solid" },
      color: palette.body,
      fontFace: "Calibri",
      fontSize,
      h: Math.min(box.h, 0.4 * (table.rows.length + 1)),
      valign: "middle",
      w: box.w,
      x: box.x,
      y: box.y,
    },
  );
}

function addChart(
  deck: Deck,
  slide: Slide,
  chart: ChartPlanV1,
  box: Box,
  palette: PresentationPaletteV1,
): void {
  const type =
    chart.type === "pie"
      ? deck.ChartType.pie
      : chart.type === "donut"
        ? deck.ChartType.doughnut
        : chart.type === "area"
          ? deck.ChartType.area
          : chart.type === "scatter"
            ? deck.ChartType.scatter
            : chart.type === "line" || chart.type === "timeline"
              ? deck.ChartType.line
              : deck.ChartType.bar;
  const barDir =
    chart.type === "horizontal_bar" || chart.type === "gantt" ? "bar" : "col";
  const barGrouping = chart.type === "stacked_bar" ? "stacked" : "clustered";
  slide.addChart(
    type,
    chart.series.map((series) => ({
      labels: [...chart.categories],
      name: series.name,
      values: [...series.values],
    })),
    {
      ...box,
      ...(chart.title
        ? {
            showTitle: true,
            title: chart.title,
            titleColor: palette.title,
            titleFontSize: 16,
          }
        : {}),
      ...(type === deck.ChartType.bar ? { barDir, barGrouping } : {}),
      ...(chart.xAxisLabel
        ? { catAxisTitle: chart.xAxisLabel, showCatAxisTitle: true }
        : {}),
      ...(chart.yAxisLabel
        ? { valAxisTitle: chart.yAxisLabel, showValAxisTitle: true }
        : {}),
      catAxisLabelColor: palette.muted,
      chartColors: [...palette.chartColors],
      legendColor: palette.muted,
      legendPos: "b",
      showLegend:
        chart.showLegend ??
        (chart.series.length > 1 ||
          chart.type === "pie" ||
          chart.type === "donut"),
      valAxisLabelColor: palette.muted,
      ...(chart.type === "pie" || chart.type === "donut"
        ? { showPercent: true }
        : {}),
    },
  );
}
