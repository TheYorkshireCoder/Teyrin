import { chartNumberFormat } from "./xlsx.js";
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

const NUMERIC_CELL = /^[-+(]?\p{Sc}?\s?\d[\d,.]*\s?[%kKmMbB]?[)]?$/u;
const WIDTH = 13.333;
const HEIGHT = 7.5;
const MARGIN = 0.6;
const CONTENT_TOP = 1.7;
const CONTENT_BOTTOM = 6.85;
const CONTENT_HEIGHT = CONTENT_BOTTOM - CONTENT_TOP;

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

/** Average width of a character, as a share of the font size. */
const CHARACTER_WIDTH = 0.5;
const LINE_HEIGHT = 1.2;

/** The height, in inches, that paragraphs need at a font size. */
function textHeight(
  paragraphs: readonly string[],
  width: number,
  fontSize: number,
  gapPoints: number,
): number {
  const perLine = Math.max(
    6,
    Math.floor(
      (Math.max(0.5, width - 0.2) * 72) / (fontSize * CHARACTER_WIDTH),
    ),
  );
  const lines = paragraphs
    .flatMap((text) => text.split(/\r?\n/u))
    .reduce(
      (sum, line) =>
        sum + Math.max(1, Math.ceil((line.trim().length * 1.04) / perLine)),
      0,
    );
  return (
    (lines * fontSize * LINE_HEIGHT +
      Math.max(0, paragraphs.length - 1) * gapPoints) /
      72 +
    0.12
  );
}

const FONT_STEPS = [28, 26, 24, 22, 20, 18, 16, 15, 14, 13, 12, 11, 10];

/** The largest font size at which the paragraphs fit the box. */
function fittingFont(
  paragraphs: readonly string[],
  box: Pick<SlideBox, "h" | "w">,
  largest: number,
  gapPoints = 0,
): number {
  return (
    FONT_STEPS.find(
      (size) =>
        size <= largest &&
        textHeight(paragraphs, box.w, size, gapPoints) <= box.h,
    ) ?? 10
  );
}

function estimateBodyBandHeight(
  body: string,
  widthInches: number,
  maxH: number,
): number {
  const needed = textHeight(body.split(/\r?\n/u), widthInches, 20, 0) + 0.12;
  return Math.max(Math.min(0.75, maxH), Math.min(maxH, needed));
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

/** Space around the text inside a card. */
function inset(box: Box): Box {
  return {
    h: box.h - 0.56,
    w: box.w - 0.6,
    x: box.x + 0.3,
    y: box.y + 0.28,
  };
}

const COLUMN_FONT = 24;
const BULLET_GAP = 12;

function columnTextHeight(
  body: string | undefined,
  bullets: readonly string[] | undefined,
  width: number,
): number {
  return (
    (body ? textHeight([body], width, 20, 0) + 0.15 : 0) +
    (bullets?.length
      ? textHeight(bullets, width - 0.35, COLUMN_FONT, BULLET_GAP)
      : 0)
  );
}

/** Two columns of words sit on cards; charts, tables and pictures do not. */
function columnsAreWords(plan: SlidePlanV1): boolean {
  return !plan.table && !plan.chart && !plan.image;
}

function columnInset(plan: SlidePlanV1, box: Box): Box {
  return columnsAreWords(plan) ? inset(box) : box;
}

function twoColumnGeometry(plan?: SlidePlanV1): {
  readonly leftBox: Box;
  readonly rightBox: Box;
} {
  const gap = 0.4;
  const colW = (WIDTH - MARGIN * 2 - gap) / 2;
  let h = CONTENT_HEIGHT;
  if (plan && columnsAreWords(plan)) {
    const explicit = Boolean(plan.rightBody || plan.rightBullets?.length);
    const half = Math.ceil((plan.bullets?.length ?? 0) / 2);
    const left = explicit
      ? columnTextHeight(plan.body, plan.bullets, colW - 0.6)
      : columnTextHeight(plan.body, plan.bullets?.slice(0, half), colW - 0.6);
    const right = explicit
      ? columnTextHeight(plan.rightBody, plan.rightBullets, colW - 0.6)
      : columnTextHeight(undefined, plan.bullets?.slice(half), colW - 0.6);
    h = Math.min(CONTENT_HEIGHT, Math.max(1.9, Math.max(left, right) + 0.7));
  }
  return {
    leftBox: { h, w: colW, x: MARGIN, y: CONTENT_TOP },
    rightBox: { h, w: colW, x: MARGIN + colW + gap, y: CONTENT_TOP },
  };
}

const COMPARISON_HEADER = 0.7;

function comparisonGeometry(plan: SlidePlanV1): {
  readonly leftBox: Box;
  readonly rightBox: Box;
} {
  const gap = 0.4;
  const colW = (WIDTH - MARGIN * 2 - gap) / 2;
  const sides = plan.comparison
    ? [plan.comparison.left, plan.comparison.right]
    : [];
  const h = sides.length
    ? Math.min(
        CONTENT_HEIGHT,
        Math.max(
          2.4,
          COMPARISON_HEADER +
            0.65 +
            Math.max(
              ...sides.map((side) =>
                columnTextHeight(side.body, side.bullets, colW - 0.6),
              ),
            ),
        ),
      )
    : CONTENT_HEIGHT;
  return {
    leftBox: { h, w: colW, x: MARGIN, y: CONTENT_TOP },
    rightBox: { h, w: colW, x: MARGIN + colW + gap, y: CONTENT_TOP },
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
  const cardH = twoRows ? (hasFooter ? 1.8 : 2.4) : hasFooter ? 2.5 : 3;
  const startY = twoRows || hasFooter ? CONTENT_TOP : 2.2;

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
    h: Math.max(0.6, CONTENT_BOTTOM - footerY),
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
    const remH = Math.max(1.2, CONTENT_BOTTOM - remY);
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
        box: { h: 1.9, w: WIDTH - COVER_LEFT - MARGIN, x: COVER_LEFT, y: 2.05 },
        half: false,
        kind: "title",
      },
      ...(sub
        ? [
            {
              box: {
                h: 1.4,
                w: WIDTH - COVER_LEFT - MARGIN,
                x: COVER_LEFT,
                y: 4.35,
              },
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
    const { leftBox, rightBox } = comparisonGeometry(plan);
    if (plan.comparison) {
      return [
        { box: leftBox, half: true, kind: "comparison_left" },
        { box: rightBox, half: true, kind: "comparison_right" },
      ];
    }
    return twoColumnContentPlacements(plan, inset(leftBox), inset(rightBox));
  }
  if (layout === "two_column") {
    const { leftBox, rightBox } = twoColumnGeometry(plan);
    return twoColumnContentPlacements(
      plan,
      columnInset(plan, leftBox),
      columnInset(plan, rightBox),
    );
  }
  if (layout === "image" && plan.image) {
    return imageLayoutPlacements(plan);
  }
  if (
    (layout === "timeline" || layout === "process_flow") &&
    plan.steps?.length
  ) {
    return stepLayoutBoxes(plan.steps);
  }
  return defaultLayoutPlacements(plan);
}

function stepLayoutBoxes(
  steps: NonNullable<SlidePlanV1["steps"]>,
): SlideLayoutPlacementV1[] {
  const count = steps.length;
  const tallest = steps.some((step) => step.detail) ? 3 : 2;
  const safeCount = Math.max(1, count);
  const cols = Math.min(4, safeCount);
  const rows = Math.ceil(safeCount / cols);
  const gapX = 0.3;
  const gapY = 0.28;
  const fullW = WIDTH - MARGIN * 2;
  const cardW = (fullW - gapX * (cols - 1)) / cols;
  const cardH = Math.min(tallest, (CONTENT_HEIGHT - gapY * (rows - 1)) / rows);
  const startY =
    rows === 1 ? CONTENT_TOP + (CONTENT_HEIGHT - cardH) * 0.35 : CONTENT_TOP;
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
    addCoverArt(cover, palette);
    cover.addText(textRuns(input.title), {
      bold: true,
      color: palette.title,
      fit: "shrink",
      fontFace: headingFace,
      fontSize: input.title.length > 60 ? 36 : 46,
      h: 2.4,
      margin: 0,
      valign: "bottom",
      w: COVER_TEXT_WIDTH,
      x: COVER_LEFT,
      y: 1.5,
    });
    if (input.subtitle) {
      cover.addText(textRuns(input.subtitle), {
        color: palette.muted,
        fit: "shrink",
        fontFace: bodyFace,
        fontSize: 22,
        h: 1.2,
        margin: 0,
        valign: "top",
        w: COVER_TEXT_WIDTH,
        x: COVER_LEFT,
        y: 4.35,
      });
    }
  }

  const slidesToRender = expandOvercrowdedSlidesV1(input.slides);
  let deckPage = includeCover ? 1 : 0;
  for (const plan of slidesToRender) {
    deckPage += 1;
    const slide = deck.addSlide();
    const layout = resolveLayout(plan);
    slide.background = {
      color: layout === "title" ? palette.coverBackground : palette.background,
    };
    if (layout === "title") {
      renderTitleSlide(slide, plan, palette);
    } else {
      slide.addText(textRuns(plan.title), {
        bold: true,
        color: palette.title,
        fit: "shrink",
        fontFace: headingFace,
        fontSize: 32,
        h: 0.8,
        margin: 0,
        valign: "bottom",
        w: WIDTH - MARGIN * 2,
        x: MARGIN,
        y: 0.35,
      });
      slide.addShape("rect", {
        fill: { color: palette.accent },
        h: 0.05,
        w: 0.75,
        x: MARGIN,
        y: 1.27,
      });
      addFooter(slide, input.title, deckPage, palette);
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

/** Shapes with this name are only decoration, so layout checks skip them. */
export const DECORATION_NAME = "Decoration";

const COVER_LEFT = 0.95;
const COVER_TEXT_WIDTH = 8;

/** Quiet shapes on the right of a cover, in the theme's own colours. */
function addCoverArt(slide: Slide, palette: PresentationPaletteV1): void {
  const panelX = 9.65;
  slide.addShape("rect", {
    fill: { color: palette.accent },
    h: HEIGHT,
    objectName: DECORATION_NAME,
    w: WIDTH - panelX,
    x: panelX,
    y: 0,
  });
  const ring = (x: number, y: number, size: number, transparency: number) =>
    slide.addShape("ellipse", {
      fill: { color: "FFFFFF", transparency },
      h: size,
      objectName: DECORATION_NAME,
      w: size,
      x,
      y,
    });
  ring(10.2, 3.9, 2.6, 88);
  ring(11.1, 2.6, 1.7, 84);
  ring(10.35, 1.5, 0.95, 78);
  slide.addShape("rect", {
    fill: { color: palette.accent },
    h: 0.06,
    w: 0.9,
    x: COVER_LEFT,
    y: 4.1,
  });
}

function addFooter(
  slide: Slide,
  title: string,
  page: number,
  palette: PresentationPaletteV1,
): void {
  const line = {
    color: palette.muted,
    fontFace: "Calibri",
    fontSize: 10,
    h: 0.3,
    margin: 0,
    valign: "middle" as const,
    y: 7.03,
  };
  slide.addText(title.length > 90 ? `${title.slice(0, 89)}…` : title, {
    ...line,
    w: 10,
    x: MARGIN,
  });
  slide.addText(String(page), {
    ...line,
    align: "right",
    w: 1,
    x: WIDTH - MARGIN - 1,
  });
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
  const placements = stepLayoutBoxes(steps);
  const cols = Math.min(4, Math.max(1, steps.length));
  steps.forEach((step, idx) => {
    const placement = placements[idx];
    if (!placement) return;
    const { box } = placement;
    addCard(slide, box, palette);
    const pad = 0.25;
    const innerW = box.w - pad * 2;
    const compact = box.h < 2.2;
    const badge = compact ? 0.42 : 0.55;
    slide.addText(String(idx + 1), {
      align: "center",
      bold: true,
      color: palette.tableHeaderText,
      fill: { color: palette.accent },
      fontFace: "Calibri",
      fontSize: compact ? 14 : 18,
      h: badge,
      margin: 0,
      shape: "ellipse",
      valign: "middle",
      w: badge,
      x: box.x + pad,
      y: box.y + pad,
    });
    if (step.date) {
      slide.addText(textRuns(step.date), {
        align: "right",
        bold: true,
        color: palette.accent,
        fit: "shrink",
        fontFace: "Calibri",
        fontSize: compact ? 12 : 14,
        h: badge,
        margin: 0,
        valign: "middle",
        w: innerW - badge - 0.1,
        x: box.x + pad + badge + 0.1,
        y: box.y + pad,
      });
    }
    const labelY = box.y + pad + badge + (compact ? 0.1 : 0.2);
    const labelBox = { h: compact ? 0.45 : 0.75, w: innerW };
    slide.addText(textRuns(step.label), {
      bold: true,
      color: palette.title,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: fittingFont([step.label], labelBox, compact ? 18 : 22),
      h: labelBox.h,
      margin: 0,
      valign: "top",
      w: innerW,
      x: box.x + pad,
      y: labelY,
    });
    if (step.detail) {
      const detailY = labelY + labelBox.h;
      const detailBox = {
        h: Math.max(0.35, box.y + box.h - 0.15 - detailY),
        w: innerW,
      };
      slide.addText(textRuns(step.detail), {
        color: palette.body,
        fit: "shrink",
        fontFace: "Calibri",
        fontSize: fittingFont([step.detail], detailBox, 16),
        h: detailBox.h,
        margin: 0,
        valign: "top",
        w: innerW,
        x: box.x + pad,
        y: detailY,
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
    h: HEIGHT,
    w: 0.35,
    x: 0,
    y: 0,
  });
  slide.addText(textRuns(plan.title), {
    bold: true,
    color: palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: plan.title.length > 70 ? 34 : 42,
    h: 1.9,
    margin: 0,
    valign: "bottom",
    w: WIDTH - COVER_LEFT - MARGIN,
    x: COVER_LEFT,
    y: 2.05,
  });
  slide.addShape("rect", {
    fill: { color: palette.accent },
    h: 0.06,
    w: 0.9,
    x: COVER_LEFT,
    y: 4.1,
  });
  const sub = plan.subtitle ?? plan.body;
  if (sub) {
    slide.addText(textRuns(sub), {
      color: palette.muted,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: 20,
      h: 1.4,
      margin: 0,
      valign: "top",
      w: WIDTH - COVER_LEFT - MARGIN,
      x: COVER_LEFT,
      y: 4.35,
    });
  }
}

/** The shared card: one flat surface with a fine edge. */
function addCard(slide: Slide, box: Box, palette: PresentationPaletteV1): void {
  slide.addShape("roundRect", {
    fill: { color: palette.cardSurface },
    h: box.h,
    line: { color: palette.cardBorder, pt: 0.75 },
    rectRadius: 0.07,
    w: box.w,
    x: box.x,
    y: box.y,
  });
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
  addCard(slide, box, palette);
  const pad = box.w < 2.6 ? 0.2 : 0.3;
  const innerW = box.w - pad * 2;
  const compact = box.h < 2.1;
  const labelH = compact ? 0.36 : 0.5;
  const deltaH = card.delta ? (compact ? 0.32 : 0.42) : 0;
  const valueH = compact ? 0.72 : 1;
  const used = labelH + valueH + deltaH;
  const top = box.y + Math.max(0.12, (box.h - used) / 2);
  slide.addText(textRuns(card.label), {
    color: palette.muted,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: fittingFont(
      [card.label],
      { h: labelH, w: innerW },
      compact ? 14 : 18,
    ),
    h: labelH,
    margin: 0,
    valign: "middle",
    w: innerW,
    x: box.x + pad,
    y: top,
  });
  const widest = Math.floor(
    (innerW * 72) / (Math.max(3, card.value.length) * 0.56),
  );
  slide.addText(textRuns(card.value), {
    bold: true,
    color: palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: Math.max(18, Math.min(compact ? 34 : 54, widest)),
    h: valueH,
    margin: 0,
    valign: "middle",
    w: innerW,
    x: box.x + pad,
    y: top + labelH,
  });
  if (card.delta) {
    // Up is not always good and down is not always bad, so changes share one
    // colour rather than claiming a verdict.
    slide.addText(textRuns(card.delta), {
      bold: true,
      color: palette.accent,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: compact ? 13 : 16,
      h: deltaH,
      margin: 0,
      valign: "middle",
      w: innerW,
      x: box.x + pad,
      y: top + labelH + valueH,
    });
  }
}

function renderComparisonLayout(
  deck: Deck,
  slide: Slide,
  plan: SlidePlanV1,
  palette: PresentationPaletteV1,
): void {
  const { leftBox, rightBox } = comparisonGeometry(plan);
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
  addCard(slide, leftBox, palette);
  addCard(slide, rightBox, palette);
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
  const edge = primary ? palette.accent : palette.cardBorder;
  slide.addShape("rect", {
    fill: { color: palette.cardSurface },
    h: box.h,
    line: { color: edge, pt: primary ? 1.25 : 0.75 },
    w: box.w,
    x: box.x,
    y: box.y,
  });
  slide.addShape("rect", {
    fill: { color: primary ? palette.accent : palette.accentSoft },
    h: COMPARISON_HEADER,
    line: { color: edge, pt: primary ? 1.25 : 0.75 },
    w: box.w,
    x: box.x,
    y: box.y,
  });
  const innerW = box.w - 0.6;
  slide.addText(textRuns(column.heading), {
    bold: true,
    color: primary ? palette.tableHeaderText : palette.title,
    fit: "shrink",
    fontFace: "Calibri",
    fontSize: fittingFont(
      [column.heading],
      { h: COMPARISON_HEADER - 0.05, w: innerW },
      22,
    ),
    h: COMPARISON_HEADER,
    margin: 0,
    valign: "middle",
    w: innerW,
    x: box.x + 0.3,
    y: box.y,
  });
  let cursorY = box.y + COMPARISON_HEADER + 0.28;
  const remainingH = () => Math.max(0.5, box.y + box.h - cursorY - 0.25);
  if (column.body) {
    const bodyH = column.bullets?.length
      ? Math.min(
          textHeight([column.body], innerW, 20, 0) + 0.1,
          remainingH() * 0.45,
        )
      : remainingH();
    addBodyText(
      slide,
      column.body,
      { h: bodyH, w: innerW, x: box.x + 0.3, y: cursorY },
      true,
      palette,
    );
    cursorY += bodyH + 0.08;
  }
  if (column.bullets?.length) {
    addBullets(
      slide,
      column.bullets,
      { h: remainingH(), w: innerW, x: box.x + 0.3, y: cursorY },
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
  const { leftBox, rightBox } = twoColumnGeometry(plan);
  if (columnsAreWords(plan)) {
    addCard(slide, leftBox, palette);
    addCard(slide, rightBox, palette);
  }
  renderTwoColumnContent(
    deck,
    slide,
    plan,
    columnInset(plan, leftBox),
    columnInset(plan, rightBox),
    palette,
  );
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
  if (
    placements.length === 1 &&
    placements[0]!.kind === "bullets" &&
    plan.bullets!.length >= 2 &&
    plan.bullets!.length <= 5 &&
    plan.bullets!.every((bullet) => bullet.length <= 150)
  ) {
    renderPointRows(slide, plan.bullets!, placements[0]!.box, palette);
    return;
  }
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

/** A few short points, each on its own row, so the slide is filled. */
function renderPointRows(
  slide: Slide,
  points: readonly string[],
  box: Box,
  palette: PresentationPaletteV1,
): void {
  const gap = 0.2;
  const rowH = Math.min(
    1.25,
    (box.h - gap * (points.length - 1)) / points.length,
  );
  const textBox = { h: rowH - 0.16, w: box.w - 0.75 };
  const fontSize = Math.min(
    ...points.map((point) => fittingFont([point], textBox, 24)),
  );
  points.forEach((point, index) => {
    const y = box.y + index * (rowH + gap);
    slide.addShape("rect", {
      fill: { color: palette.cardSurface },
      h: rowH,
      w: box.w,
      x: box.x,
      y,
    });
    slide.addShape("rect", {
      fill: { color: palette.accent },
      h: rowH,
      w: 0.08,
      x: box.x,
      y,
    });
    slide.addText(textRuns(point), {
      color: palette.body,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize,
      h: rowH,
      margin: 0,
      valign: "middle",
      w: textBox.w,
      x: box.x + 0.4,
      y,
    });
  });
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
    fontSize: fittingFont([body], box, half ? 20 : 24),
    margin: 0,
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
          ...(runIndex === 0 ? { bullet: { indent: 20 } } : {}),
          ...(runIndex === all.length - 1 && bulletIndex < bullets.length - 1
            ? { breakLine: true }
            : {}),
          paraSpaceAfter: BULLET_GAP,
        },
        text: run.text,
      })),
    ),
    {
      ...box,
      color: palette.body,
      fit: "shrink",
      fontFace: "Calibri",
      fontSize: fittingFont(
        bullets,
        { h: box.h, w: box.w - 0.35 },
        half ? COLUMN_FONT : 24,
        BULLET_GAP,
      ),
      margin: 0,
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
  const lines = table.rows.length + 1;
  const rowH = Math.min(lines <= 6 ? 0.72 : 0.62, box.h / lines);
  const longest = table.columns.map((column, index) =>
    Math.max(
      column.length,
      ...table.rows.map((row) => (row[index] ?? "").length),
      3,
    ),
  );
  const weights = longest.map((length) =>
    length <= 20 ? length + 4 : 24 + Math.sqrt(length - 20) * 5,
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const colW = weights.map((weight) => (weight / total) * box.w);
  // The largest size at which every cell fits its row.
  const fontSize = Math.min(
    ...[table.columns, ...table.rows].flatMap((row) =>
      row.map((cell, index) =>
        fittingFont([cell], { h: rowH + 0.06, w: colW[index]! - 0.15 }, 20),
      ),
    ),
  );
  const numeric = table.columns.map((_, index) => {
    const values = table.rows
      .map((row) => (row[index] ?? "").trim())
      .filter((value) => value !== "" && value !== "-" && value !== "—");
    return (
      values.length > 0 && values.every((value) => NUMERIC_CELL.test(value))
    );
  });
  const align = (index: number) =>
    numeric[index] ? ("right" as const) : ("left" as const);
  const rule = { color: palette.tableBorder, pt: 0.75, type: "solid" as const };
  const none = { type: "none" as const };
  const isTotal = (rowIndex: number, row: readonly string[]) =>
    rowIndex === table.rows.length - 1 &&
    /^(?:sub-?|grand |net )?total\b/iu.test(row[0] ?? "");
  slide.addTable(
    [
      table.columns.map((column, index) => ({
        options: {
          align: align(index),
          bold: true,
          border: [none, none, none, none] as [
            typeof none,
            typeof none,
            typeof none,
            typeof none,
          ],
          color: palette.tableHeaderText,
          fill: { color: palette.accent },
        },
        text: column,
      })),
      ...table.rows.map((row, rowIndex) =>
        row.map((cell, index) => ({
          options: {
            align: align(index),
            ...(isTotal(rowIndex, row) ? { bold: true } : {}),
            border: [none, none, rule, none] as [
              typeof none,
              typeof none,
              typeof rule,
              typeof none,
            ],
            color: isTotal(rowIndex, row) ? palette.title : palette.body,
            fill: {
              color:
                rowIndex % 2 === 1 || isTotal(rowIndex, row)
                  ? palette.cardSurface
                  : palette.background,
            },
          },
          text: cell.replace(/\*\*/gu, ""),
        })),
      ),
    ],
    {
      autoPage: false,
      colW,
      color: palette.body,
      fontFace: "Calibri",
      fontSize,
      h: rowH * lines,
      margin: [0.03, 0.14, 0.03, 0.14],
      rowH,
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
      barGapWidthPct: 60,
      catAxisLabelColor: palette.muted,
      catAxisLabelFontFace: "Calibri",
      catAxisLabelFontSize: 14,
      catAxisLineColor: palette.tableBorder,
      catGridLine: { style: "none" },
      chartColors: [...palette.chartColors],
      ...(chart.type === "donut" ? { holeSize: 58 } : {}),
      legendColor: palette.muted,
      legendFontFace: "Calibri",
      legendFontSize: 14,
      legendPos: "b",
      showLegend:
        chart.showLegend ??
        (chart.series.length > 1 ||
          chart.type === "pie" ||
          chart.type === "donut"),
      valAxisLabelColor: palette.muted,
      valAxisLabelFontFace: "Calibri",
      valAxisLabelFontSize: 12,
      valAxisLabelFormatCode: chartNumberFormat(chart),
      valAxisLineShow: false,
      valGridLine: { color: palette.tableBorder, size: 0.5 },
      ...(chart.type === "pie" || chart.type === "donut"
        ? {
            dataLabelColor: "FFFFFF",
            dataLabelFontBold: true,
            dataLabelFontSize: 14,
            showPercent: true,
          }
        : {}),
    },
  );
}
