import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

import { cellRef, columnName } from "../cells.js";
import { DOCUMENT_THEME } from "../docx.js";
import { paperOf } from "../locale.js";
import { escapeXml, NS, XML_HEADER } from "../xml.js";
import { coreProperties, override, relationships } from "../xlsx.js";
import { pricedFacts } from "./html.js";
import {
  groupName,
  parsePricedPlan,
  pricedColumns,
  pricedFormats,
  pricedLabel,
  pricePlan,
  totalName,
  type PricedDocumentV1,
  type PricedLabelV1,
} from "./plan.js";

/** In the order of the cellXfs in stylesXml, after the plain default. */
const STYLE = {
  title: 1,
  label: 2,
  fact: 3,
  head: 4,
  headRight: 5,
  text: 6,
  quantity: 7,
  price: 8,
  percent: 9,
  amount: 10,
  section: 11,
  sumText: 12,
  sum: 13,
  dueText: 14,
  due: 15,
  lead: 16,
  input: 17,
  inputPercent: 18,
  inputQuantity: 19,
} as const;

const REQUEST_NS = "https://teyrin.app/priced/1";
const REQUEST_PART = "customXml/item1.xml";
const MAX_CELL = 32_000;

function stylesXml(decimals: number): string {
  const t = DOCUMENT_THEME;
  const places = decimals ? `.${"0".repeat(decimals)}` : "";
  const xf = (
    format: number,
    font: number,
    fill: number,
    border: number,
    align: string,
  ) =>
    `<xf numFmtId="${format}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment ${align}/></xf>`;
  const solid = (colour: string) =>
    `<fill><patternFill patternType="solid"><fgColor rgb="FF${colour}"/><bgColor indexed="64"/></patternFill></fill>`;
  const font = (size: number, colour: string, look = "") =>
    `<font>${look}<sz val="${size}"/><color rgb="FF${colour}"/><name val="Calibri"/></font>`;
  const wrap = 'vertical="top" wrapText="1"';
  const right = 'horizontal="right" vertical="top"';
  // Blue for figures a person types, black for ones worked out.
  const styles = [
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    xf(0, 1, 0, 0, 'vertical="center"'),
    xf(0, 2, 0, 0, wrap),
    xf(0, 0, 0, 0, wrap),
    xf(
      0,
      3,
      2,
      0,
      'horizontal="left" indent="1" vertical="center" wrapText="1"',
    ),
    xf(0, 3, 2, 0, 'horizontal="right" vertical="center" wrapText="1"'),
    xf(0, 0, 0, 1, `horizontal="left" indent="1" ${wrap}`),
    xf(166, 0, 0, 1, right),
    xf(165, 0, 0, 1, right),
    xf(167, 0, 0, 1, right),
    xf(164, 0, 0, 1, right),
    xf(0, 4, 0, 1, 'vertical="center"'),
    xf(0, 4, 3, 1, wrap),
    xf(164, 4, 3, 1, right),
    xf(0, 3, 2, 0, wrap),
    xf(164, 3, 2, 0, right),
    xf(0, 5, 0, 1, wrap),
    xf(165, 6, 0, 1, right),
    xf(167, 6, 0, 1, right),
    xf(166, 6, 0, 1, right),
  ];
  return (
    `${XML_HEADER}<styleSheet xmlns="${NS.spreadsheet}">` +
    `<numFmts count="4"><numFmt numFmtId="164" formatCode="#,##0${places};-#,##0${places}"/><numFmt numFmtId="165" formatCode="#,##0${places || ".##"}${places ? "##" : ""}"/><numFmt numFmtId="166" formatCode="#,##0.####"/><numFmt numFmtId="167" formatCode="0.###&quot;%&quot;"/></numFmts>` +
    `<fonts count="7">${font(10, t.body)}${font(18, t.navy, "<b/>")}${font(10, t.muted)}${font(10, "FFFFFF", "<b/>")}${font(10, t.navy, "<b/>")}${font(10, t.muted, "<i/>")}${font(10, "1F4FD8")}</fonts>` +
    `<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>${solid(t.navy)}${solid("EEF2FA")}</fills>` +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left/><right/><top/><bottom style="thin"><color rgb="FFE3E8EF"/></bottom><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${styles.length}">${styles.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>'
  );
}

const words = (ref: string, value: string, style: number) =>
  value
    ? `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value.slice(0, MAX_CELL))}</t></is></c>`
    : `<c r="${ref}" s="${style}"/>`;
const figure = (ref: string, value: number | undefined, style: number) =>
  value === undefined
    ? `<c r="${ref}" s="${style}"/>`
    : `<c r="${ref}" s="${style}"><v>${value}</v></c>`;
const sum = (ref: string, formula: string, value: number, style: number) =>
  `<c r="${ref}" s="${style}"><f>${escapeXml(formula)}</f><v>${value}</v></c>`;
/** A sum over many cells, in groups Excel accepts. */
function addUp(refs: readonly string[]): string {
  const parts: string[] = [];
  for (let at = 0; at < refs.length; at += 200)
    parts.push(`SUM(${refs.slice(at, at + 200).join(",")})`);
  return parts.join("+") || "0";
}

/**
 * The document as a workbook whose totals are formulas, so a changed price
 * or quantity carries through. The request is kept inside, to change later.
 */
export function buildPricedWorkbook(
  document: PricedDocumentV1,
  request: unknown,
): Uint8Array {
  const { decimals, groups, plan } = document;
  const formats = pricedFormats(document);
  const say = (label: PricedLabelV1) => pricedLabel(plan, label);
  const has = pricedColumns(document);
  const taxed = plan.taxes.length > 0;
  const round = (formula: string) => `ROUND(${formula},${decimals})`;

  type Name =
    | "amount"
    | "complete"
    | "description"
    | "discount"
    | "period"
    | "previous"
    | "price"
    | "quantity"
    | "ref"
    | "tax"
    | "toDate"
    | "unit";
  const columns: (readonly [Name, string, number])[] = [
    ["ref", say("Ref"), 10],
    ["description", say("Description"), 58],
    ["quantity", say("Quantity"), 11],
    ["unit", say("Unit"), 8],
    ["price", say(plan.kind === "bill_of_quantities" ? "Rate" : "Price"), 13],
    ...(has.discount ? [["discount", say("Discount"), 10] as const] : []),
    ...(taxed ? [["tax", say("Tax"), 16] as const] : []),
    [
      "amount",
      `${say(has.application ? "Contract value" : "Amount")} (${plan.currency})`,
      17,
    ],
    ...(has.application
      ? [
          ["complete", say("Complete"), 11] as const,
          ["toDate", say("To date"), 16] as const,
          ["previous", say("Previous"), 16] as const,
          ["period", say("This period"), 16] as const,
        ]
      : []),
  ];
  const letter = (name: Name) =>
    columnName(columns.findIndex(([one]) => one === name) + 1);
  const numeric = new Set<Name>([
    "amount",
    "complete",
    "discount",
    "period",
    "previous",
    "price",
    "quantity",
    "toDate",
  ]);
  /** The column whose figures the totals come from. */
  const value = has.application ? letter("toDate") : letter("amount");
  const valueIndex = columns.findIndex(
    ([one]) => one === (has.application ? "toDate" : "amount"),
  );
  const beforeValue = columnName(valueIndex);

  const rows: string[] = [];
  const row = (cells: readonly string[], height?: number) =>
    rows.push(
      `<row r="${rows.length + 1}"${height ? ` ht="${height}" customHeight="1"` : ""}>${cells.join("")}</row>`,
    );
  const next = () => rows.length + 1;
  const tall = (value: string, width: number) =>
    Math.min(
      400,
      4 +
        13 *
          value
            .split("\n")
            .reduce(
              (lines, one) =>
                lines + Math.max(1, Math.ceil([...one].length / width)),
              0,
            ),
    );
  row([words("A1", plan.title.replaceAll("\n", " "), STYLE.title)], 28);
  for (const [name, fact] of pricedFacts(document))
    row([
      words(`A${next()}`, name, STYLE.label),
      words(`B${next()}`, fact, STYLE.fact),
    ]);
  for (const [label, party] of [
    ["From", plan.from],
    ["To", plan.to],
  ] as const)
    if (party) {
      const about = [
        party.name,
        ...party.lines,
        ...(party.taxNumber
          ? [`${say("Tax number")}: ${party.taxNumber}`]
          : []),
      ].join("\n");
      row(
        [
          words(`A${next()}`, say(label), STYLE.label),
          words(`B${next()}`, about, STYLE.fact),
        ],
        tall(about, 60),
      );
    }
  row([]);
  const headRow = next();
  row(
    columns.map(([name, title], index) =>
      words(
        cellRef(index + 1, headRow),
        title,
        numeric.has(name) ? STYLE.headRight : STYLE.head,
      ),
    ),
    30,
  );

  const firstLine = next();
  const sectionSums: string[] = [];
  const several = document.sections.length > 1;
  for (const section of document.sections) {
    if (section.name)
      row(
        columns.map((_, index) =>
          words(
            cellRef(index + 1, next()),
            index === 0 ? section.name! : "",
            STYLE.section,
          ),
        ),
        20,
      );
    const from = next();
    for (const one of section.lines) {
      const { line } = one;
      const at = next();
      const cell = (name: Name) => `${letter(name)}${at}`;
      const lead = one.state === "heading";
      const measured = one.state !== "heading" && line.amount === undefined;
      const discounted = has.discount
        ? `*(1-${cell("discount")}/100)`
        : line.discountPercent
          ? `*${1 - line.discountPercent / 100}`
          : "";
      row(
        columns.map(([name]) => {
          const ref = cell(name);
          if (name === "ref") return words(ref, line.ref ?? "", STYLE.text);
          if (name === "description")
            return words(ref, line.description, lead ? STYLE.lead : STYLE.text);
          if (lead) return words(ref, "", STYLE.text);
          switch (name) {
            case "quantity":
              return figure(ref, line.quantity, STYLE.inputQuantity);
            case "unit":
              return words(ref, line.unit ?? "", STYLE.text);
            case "price":
              return figure(ref, line.price, STYLE.input);
            case "discount":
              return figure(ref, line.discountPercent, STYLE.inputPercent);
            case "tax":
              return words(
                ref,
                one.state === "unpriced"
                  ? groupName(groups[0])
                  : groupName(groups[one.group]),
                STYLE.text,
              );
            case "amount":
              if (!measured)
                return line.discountPercent
                  ? sum(
                      ref,
                      round(`${line.amount!}${discounted}`),
                      one.amount!,
                      STYLE.amount,
                    )
                  : figure(ref, one.amount, STYLE.input);
              return sum(
                ref,
                round(
                  `${line.quantity === undefined ? "" : `${cell("quantity")}*`}${cell("price")}${discounted}`,
                ),
                one.amount ?? 0,
                STYLE.amount,
              );
            case "complete":
              return figure(
                ref,
                line.completed === undefined
                  ? (line.percentComplete ?? 0)
                  : undefined,
                STYLE.inputPercent,
              );
            case "toDate":
              return line.completed === undefined
                ? sum(
                    ref,
                    round(`${cell("amount")}*${cell("complete")}/100`),
                    one.toDate ?? 0,
                    STYLE.amount,
                  )
                : figure(ref, one.toDate, STYLE.input);
            case "previous":
              return figure(ref, one.previous ?? 0, STYLE.input);
            case "period":
              return sum(
                ref,
                `${cell("toDate")}-${cell("previous")}`,
                Number(
                  ((one.toDate ?? 0) - (one.previous ?? 0)).toFixed(decimals),
                ),
                STYLE.amount,
              );
          }
        }),
        tall(line.description, 58),
      );
    }
    const to = next() - 1;
    if (!several) {
      sectionSums.push(`${value}${from}:${value}${to}`);
      continue;
    }
    const at = next();
    sectionSums.push(`${value}${at}`);
    row(
      columns.map(([name], index) => {
        const ref = cellRef(index + 1, at);
        const totals: Partial<Record<Name, number>> = {
          amount: section.amount,
          period: Number((section.toDate - section.previous).toFixed(decimals)),
          previous: section.previous,
          toDate: section.toDate,
        };
        return totals[name] !== undefined
          ? sum(
              ref,
              `SUM(${letter(name)}${from}:${letter(name)}${to})`,
              totals[name],
              STYLE.sum,
            )
          : words(
              ref,
              name === "description" ? say("Subtotal") : "",
              STYLE.sumText,
            );
      }),
    );
  }
  const lastLine = next() - 1;
  row([]);

  // The totals, each worked from the ones above it.
  const tidy = (name: string) =>
    name
      .replace(/[\\/?*[\]:'\n]/gu, " ")
      .trim()
      .slice(0, 28)
      .trim();
  const title = tidy(plan.title);
  const sheetName = !title || /^history$/iu.test(title) ? "1" : title;
  const taxTitle = tidy(say("Tax")) || "2";
  const taxName =
    taxTitle.toLowerCase() === sheetName.toLowerCase()
      ? `${taxTitle} 2`
      : taxTitle;
  const mainSheet = `'${sheetName}'`;
  const taxSheet = `'${taxName}'`;
  const groupRow = (index: number) => 3 + index;
  const groupsEnd = groupRow(groups.length - 1);
  const totalRow = groupsEnd + 1;
  const taxColumn = (index: number) => columnName(5 + index);
  const placed = new Map<string, string>();
  const running: string[] = [];
  let net = "";
  const after: string[] = [];
  let share = "";
  document.totals.forEach((one, index) => {
    const at = next();
    const cell = `${value}${at}`;
    const rate = `${beforeValue}${at}`;
    const last = index === document.totals.length - 1;
    let formula: string | undefined;
    switch (one.key) {
      case "subtotal":
        formula = addUp(sectionSums);
        running.push(cell);
        placed.set("subtotal", cell);
        break;
      case "addition":
      case "discount":
      case "previous":
      case "retention": {
        const sign = one.key === "addition" ? "" : "-";
        formula =
          one.percent === undefined
            ? undefined
            : `${sign}${round(`${addUp(running)}*${rate}/100`)}`;
        running.push(cell);
        break;
      }
      case "net":
        net = cell;
        share = addUp(running);
        formula = taxed ? `${taxSheet}!D${totalRow}` : share;
        after.push(cell);
        break;
      case "tax": {
        const tax = plan.taxes.findIndex((each) => each.name === one.name);
        formula = `${taxSheet}!${taxColumn(tax)}${totalRow}`;
        after.push(cell);
        break;
      }
      case "total":
        // Without tax or adjustments the total is simply the lines.
        formula = after.length ? addUp(after) : addUp(running);
        after.length = 0;
        after.push(cell);
        break;
      case "deduction":
        formula =
          one.percent === undefined
            ? undefined
            : `-${round(`${one.on === undefined ? net || cell : one.on}*${rate}/100`)}`;
        after.push(cell);
        break;
      case "paid":
        after.push(cell);
        break;
      case "due":
        formula = addUp(after);
        break;
    }
    const strong = last || one.key === "total";
    const [textStyle, valueStyle] = last
      ? [STYLE.dueText, STYLE.due]
      : strong
        ? [STYLE.sumText, STYLE.sum]
        : [STYLE.text, formula ? STYLE.amount : STYLE.input];
    row(
      columns.flatMap((_, column) => {
        const ref = cellRef(column + 1, at);
        if (column === 1) return [words(ref, totalName(plan, one), textStyle)];
        if (column === valueIndex)
          return [
            formula
              ? sum(ref, formula, one.amount, valueStyle)
              : figure(ref, one.amount, valueStyle),
          ];
        // Tax rates are set on the Tax sheet and only shown here.
        if (column === valueIndex - 1 && one.percent !== undefined)
          return [
            one.key === "tax"
              ? sum(
                  ref,
                  `${taxSheet}!${taxColumn(plan.taxes.findIndex((each) => each.name === one.name))}1`,
                  one.percent,
                  STYLE.percent,
                )
              : figure(ref, one.percent, STYLE.inputPercent),
          ];
        return column > valueIndex ? [] : [words(ref, "", textStyle)];
      }),
    );
  });
  const extra = [
    ...(plan.payTo.length
      ? [[say("Payment details"), plan.payTo.join("\n")] as const]
      : []),
    ...(plan.pricesIncludeTax
      ? [[say("Notes"), say("Prices include tax")] as const]
      : []),
    ...plan.notes.map((one) => [say("Notes"), one] as const),
  ];
  if (extra.length) row([]);
  for (const [name, note] of extra)
    row(
      [
        words(`A${next()}`, name, STYLE.label),
        words(`B${next()}`, note, STYLE.fact),
      ],
      tall(note, 60),
    );

  const paper = paperOf(plan.country) === "Letter" ? 1 : 9;
  const wide = columns.length > 8;
  const page =
    '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.7" header="0.3" footer="0.3"/>' +
    `<pageSetup paperSize="${paper}" orientation="${wide ? "landscape" : "portrait"}" fitToWidth="1" fitToHeight="0"/>` +
    `<headerFooter><oddFooter>&amp;R${escapeXml(say("Page").replaceAll("&", "&&"))} &amp;P / &amp;N</oddFooter></headerFooter>`;
  const direction = formats.rightToLeft ? ' rightToLeft="1"' : "";
  const open = `${XML_HEADER}<worksheet xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}"><sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>`;
  const main =
    `${open}<sheetViews><sheetView showGridLines="0" tabSelected="1"${direction} workbookViewId="0"><pane ySplit="${headRow}" topLeftCell="A${headRow + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="16"/><cols>${columns
      .map(
        ([, , width], index) =>
          `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`,
      )
      .join(
        "",
      )}</cols><sheetData>${rows.join("")}</sheetData>${page}</worksheet>`;

  // How each tax was reached, one row for each mix of taxes on the lines.
  const subtotal = placed.get("subtotal")!;
  const total = document.totals.find((one) => one.key === "net");
  const taxRows = taxed
    ? [
        `<row r="1">${words("A1", say("Tax"), STYLE.title)}${plan.taxes
          .map((tax, index) =>
            figure(`${taxColumn(index)}1`, tax.rate, STYLE.inputPercent),
          )
          .join("")}</row>`,
        `<row r="2">${[
          say("Tax"),
          say("Subtotal"),
          `${say("Total")} (${plan.currency})`,
          say("Net total"),
          ...plan.taxes.map((tax) => tax.name),
        ]
          .map((name, index) =>
            words(
              cellRef(index + 1, 2),
              name,
              index ? STYLE.headRight : STYLE.head,
            ),
          )
          .join("")}</row>`,
        ...groups.map((group, index) => {
          const at = groupRow(index);
          const isLast = index === groups.length - 1;
          const all = `(${share.replaceAll(/([A-Z]+\d+)/gu, `${mainSheet}!$1`)})`;
          const first = `${mainSheet}!${subtotal}`;
          const rates = plan.taxes
            .map((tax, one) =>
              group.names.includes(tax.name) ? `${taxColumn(one)}$1` : "",
            )
            .filter(Boolean);
          const lastTax = plan.taxes.findLastIndex((tax) =>
            group.names.includes(tax.name),
          );
          return `<row r="${at}">${words(`A${at}`, groupName(group), STYLE.text)}${sum(
            `B${at}`,
            `SUMIF(${mainSheet}!$${letter("tax")}$${firstLine}:$${letter("tax")}$${lastLine},A${at},${mainSheet}!$${value}$${firstLine}:$${value}$${lastLine})`,
            group.lines,
            STYLE.amount,
          )}${sum(
            `C${at}`,
            isLast
              ? groups.length === 1
                ? all
                : round(`${all}-SUM(C3:C${at - 1})`)
              : `IF(${first}=0,0,${round(`B${at}*${all}/${first}`)})`,
            group.share,
            STYLE.amount,
          )}${sum(
            `D${at}`,
            plan.pricesIncludeTax && rates.length
              ? round(`C${at}*100/(100+${rates.join("+")})`)
              : `C${at}`,
            group.net,
            STYLE.amount,
          )}${plan.taxes
            .map((tax, one) => {
              const ref = `${taxColumn(one)}${at}`;
              if (!group.names.includes(tax.name))
                return words(ref, "", STYLE.text);
              // Prices before tax: what this tax is charged on.
              if (!plan.pricesIncludeTax)
                return sum(ref, `D${at}`, group.net, STYLE.amount);
              const others = plan.taxes
                .map((_, each) => each)
                .filter(
                  (each) =>
                    each < one && group.names.includes(plan.taxes[each]!.name),
                )
                .map((each) => `-${taxColumn(each)}${at}`)
                .join("");
              return sum(
                ref,
                one === lastTax
                  ? round(`C${at}-D${at}${others}`)
                  : round(`D${at}*${taxColumn(one)}$1/100`),
                group.taxes[one]!,
                STYLE.amount,
              );
            })
            .join("")}</row>`;
        }),
        `<row r="${totalRow}">${words(`A${totalRow}`, say("Total"), STYLE.sumText)}${(
          [
            ["B", groups.reduce((all, one) => all + one.lines, 0)],
            ["C", groups.reduce((all, one) => all + one.share, 0)],
            ["D", total?.amount ?? 0],
          ] as const
        )
          .map(([column, amount]) =>
            sum(
              `${column}${totalRow}`,
              `SUM(${column}3:${column}${groupsEnd})`,
              Number(amount.toFixed(decimals)),
              STYLE.sum,
            ),
          )
          .join("")}${plan.taxes
          .map((tax, index) => {
            const column = taxColumn(index);
            const all = `SUM(${column}3:${column}${groupsEnd})`;
            return sum(
              `${column}${totalRow}`,
              plan.pricesIncludeTax ? all : round(`${all}*${column}1/100`),
              document.totals.find(
                (one) => one.key === "tax" && one.name === tax.name,
              )!.amount,
              STYLE.sum,
            );
          })
          .join("")}</row>`,
      ]
    : [];
  const part = "application/vnd.openxmlformats-officedocument.spreadsheetml";
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `${XML_HEADER}<Types xmlns="${NS.contentTypes}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        override("/xl/workbook.xml", `${part}.sheet.main+xml`) +
        override("/xl/styles.xml", `${part}.styles+xml`) +
        override("/xl/worksheets/sheet1.xml", `${part}.worksheet+xml`) +
        (taxed
          ? override("/xl/worksheets/sheet2.xml", `${part}.worksheet+xml`)
          : "") +
        override(
          "/docProps/core.xml",
          "application/vnd.openxmlformats-package.core-properties+xml",
        ) +
        "</Types>",
    ),
    "_rels/.rels": strToU8(
      `${XML_HEADER}<Relationships xmlns="${NS.packageRelationships}"><Relationship Id="rId1" Type="${NS.officeRelationships}/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="${NS.officeRelationships}/customXml" Target="${REQUEST_PART}"/></Relationships>`,
    ),
    [REQUEST_PART]: strToU8(
      `${XML_HEADER}<request xmlns="${REQUEST_NS}">${escapeXml(JSON.stringify(request))}</request>`,
    ),
    "docProps/core.xml": strToU8(coreProperties(plan.title)),
    "xl/_rels/workbook.xml.rels": strToU8(
      relationships([
        ["rId1", "worksheet", "worksheets/sheet1.xml"],
        ["rId3", "styles", "styles.xml"],
        ...(taxed
          ? ([["rId2", "worksheet", "worksheets/sheet2.xml"]] as const)
          : []),
      ]),
    ),
    "xl/styles.xml": strToU8(stylesXml(decimals)),
    "xl/workbook.xml": strToU8(
      `${XML_HEADER}<workbook xmlns="${NS.spreadsheet}" xmlns:r="${NS.officeRelationships}"><bookViews><workbookView/></bookViews><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>${taxed ? `<sheet name="${escapeXml(taxName)}" sheetId="2" r:id="rId2"/>` : ""}</sheets>` +
        `<definedNames><definedName name="_xlnm.Print_Titles" localSheetId="0">${escapeXml(`'${sheetName}'`)}!$${headRow}:$${headRow}</definedName></definedNames>` +
        '<calcPr calcId="191029"/></workbook>',
    ),
    "xl/worksheets/sheet1.xml": strToU8(main),
    ...(taxed
      ? {
          "xl/worksheets/sheet2.xml": strToU8(
            `${open}<sheetViews><sheetView showGridLines="0"${direction} workbookViewId="0"/></sheetViews><sheetFormatPr defaultRowHeight="16"/><cols><col min="1" max="1" width="30" customWidth="1"/><col min="2" max="${4 + plan.taxes.length}" width="17" customWidth="1"/></cols><sheetData>${taxRows.join("")}</sheetData>${page}</worksheet>`,
          ),
        }
      : {}),
  };
  return zipSync(files, { level: 6, mtime: new Date("2026-01-01T00:00:00Z") });
}

/**
 * The request a workbook was made from. Undefined when it is not one of
 * ours, and an error when its figures were changed since, as the request
 * no longer says what the workbook does.
 */
export function readPricedRequest(
  bytes: Uint8Array,
): { readonly request: Readonly<Record<string, unknown>> } | undefined {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (file) =>
        (file.name === REQUEST_PART ||
          file.name === "xl/worksheets/sheet1.xml") &&
        file.originalSize < 40_000_000,
    });
  } catch {
    return undefined;
  }
  const xml = files[REQUEST_PART];
  const sheet = files["xl/worksheets/sheet1.xml"];
  if (!xml || !sheet) return undefined;
  const found = new RegExp(
    `<request xmlns="${REQUEST_NS}">([^<]*)</request>`,
    "u",
  ).exec(strFromU8(xml));
  if (!found) return undefined;
  try {
    const request = JSON.parse(
      found[1]!
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&#39;", "'")
        .replaceAll("&amp;", "&"),
    ) as Readonly<Record<string, unknown>>;
    const again = unzipSync(
      buildPricedWorkbook(pricePlan(parsePricedPlan(request)), request),
    )["xl/worksheets/sheet1.xml"]!;
    return Buffer.compare(Buffer.from(again), Buffer.from(sheet)) === 0
      ? { request }
      : undefined;
  } catch {
    return undefined;
  }
}
