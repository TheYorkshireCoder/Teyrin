import {
  DOMParser,
  type Element as XmlElement,
  type Node as XmlNode,
} from "@xmldom/xmldom";

/*
 * First-class local XML parser, validator, and structure-preserving editor.
 * Security posture:
 * - DTDs (<!DOCTYPE>, <!ENTITY>) and external entity resolution are strictly forbidden.
 * - Embedded transform instructions (<?xml-stylesheet>) are blocked and never executed.
 * - Byte size, nesting depth, attribute count, and node count are strictly bounded.
 * - Well-formedness, local XSD schema conformance, and business rules remain separate outcomes.
 */

export const XML_LIMITS = {
  maxAttributesPerElement: 256,
  maxBytes: 10 * 1024 * 1024,
  maxDepth: 64,
  maxNodes: 100_000,
} as const;

export type XmlDiagnosticKindV1 =
  "business_rule" | "schema" | "security" | "syntax";

export interface XmlDiagnosticV1 {
  readonly code: string;
  readonly column?: number;
  readonly kind: XmlDiagnosticKindV1;
  readonly line?: number;
  readonly message: string;
  readonly path?: string;
}

export interface XmlTreeNodeV1 {
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlTreeNodeV1[];
  readonly comments?: readonly string[];
  readonly line?: number;
  readonly name: string;
  readonly namespaceUri?: string;
  readonly text?: string;
}

export interface XmlValidationReportV1 {
  readonly elementCount: number;
  readonly encoding?: string;
  readonly errors: readonly XmlDiagnosticV1[];
  readonly maxDepth: number;
  readonly namespaces: Readonly<Record<string, string>>;
  readonly rootElement?: string;
  readonly rootNamespace?: string;
  readonly schemaName?: string;
  readonly schemaStatus: "invalid" | "not_applied" | "partial" | "valid";
  readonly schemaVersion?: string;
  readonly status: "malformed" | "well_formed";
  readonly tree?: XmlTreeNodeV1;
  readonly unsupportedConstructs?: readonly string[];
  readonly warnings: readonly string[];
  readonly wellFormed: boolean;
}

export type XmlEditOperationV1 =
  | {
      readonly afterTag?: string;
      readonly attributes?: Readonly<Record<string, string>>;
      readonly op: "add_element";
      readonly parentPath: string;
      readonly tag: string;
      readonly text?: string;
    }
  | {
      readonly op: "remove_element";
      readonly path: string;
    }
  | {
      readonly find: string;
      readonly op: "replace_text";
      readonly replace: string;
    }
  | {
      readonly name: string;
      readonly op: "set_attribute";
      readonly path: string;
      readonly value: string;
    }
  | {
      readonly op: "set_element_text";
      readonly path: string;
      readonly value: string;
    };

export interface XmlEditResultV1 {
  readonly changed: boolean;
  readonly diff: string;
  readonly ok: boolean;
  readonly validation: XmlValidationReportV1;
  readonly xml: string;
}

export interface ParseAndValidateXmlOptionsV1 {
  readonly checkInvoiceBusinessRules?: boolean;
  readonly maxAttributesPerElement?: number;
  readonly maxBytes?: number;
  readonly maxDepth?: number;
  readonly maxNodes?: number;
  readonly schemaMap?: Readonly<Record<string, string>>;
  readonly schemaName?: string;
  readonly schemaVersion?: string;
  readonly xsd?: string;
}

const NODE_TYPE_ELEMENT = 1;
const NODE_TYPE_TEXT = 3;
const NODE_TYPE_CDATA = 4;
const NODE_TYPE_COMMENT = 8;

const XML_BUILT_IN_NS = "http://www.w3.org/XML/1998/namespace";
const XMLNS_NS = "http://www.w3.org/2000/xmlns/";
const XSD_NS = "http://www.w3.org/2001/XMLSchema";

interface LineCol {
  readonly column: number;
  readonly line: number;
}

function positionAt(source: string, offset: number): LineCol {
  let line = 1;
  let lastBreak = -1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i += 1) {
    if (source.charCodeAt(i) === 10) {
      line += 1;
      lastBreak = i;
    }
  }
  return { column: limit - lastBreak, line };
}

function isNameStartChar(ch: string): boolean {
  if (!ch) return false;
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 58 ||
    code >= 0xc0
  );
}

function isNameChar(ch: string): boolean {
  if (isNameStartChar(ch)) return true;
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 48 && code <= 57) || code === 45 || code === 46 || code === 0xb7
  );
}

function localNameOf(qName: string): string {
  const idx = qName.indexOf(":");
  return idx >= 0 ? qName.slice(idx + 1) : qName;
}

function prefixOf(qName: string): string | undefined {
  const idx = qName.indexOf(":");
  return idx > 0 ? qName.slice(0, idx) : undefined;
}

interface ScannedSpan {
  readonly attributes: Readonly<Record<string, string>>;
  readonly closeStartOffset: number | undefined;
  readonly column: number;
  readonly depth: number;
  readonly endOffset: number;
  readonly indexAmongSameTag: number;
  readonly line: number;
  readonly openEndOffset: number;
  readonly path: string;
  readonly selfClosing: boolean;
  readonly startOffset: number;
  readonly tagName: string;
}

interface StructuralScanResult {
  readonly encoding?: string;
  readonly errors: readonly XmlDiagnosticV1[];
  readonly maxDepth: number;
  readonly namespaces: Readonly<Record<string, string>>;
  readonly spans: readonly ScannedSpan[];
  readonly warnings: readonly string[];
}

function scanXmlStructure(
  xmlText: string,
  limits: {
    readonly maxAttributesPerElement: number;
    readonly maxDepth: number;
    readonly maxNodes: number;
  },
): StructuralScanResult {
  const errors: XmlDiagnosticV1[] = [];
  const warnings: string[] = [];
  const namespaces: Record<string, string> = {};
  const spans: ScannedSpan[] = [];
  let maxDepth = 0;
  let elementCount = 0;
  let rootCount = 0;
  let rootClosed = false;
  let encoding: string | undefined;

  interface StackFrame {
    readonly attributes: Record<string, string>;
    readonly childTagCounts: Map<string, number>;
    readonly column: number;
    readonly depth: number;
    readonly indexAmongSameTag: number;
    readonly line: number;
    readonly nsBindings: Map<string, string>;
    readonly openEndOffset: number;
    readonly path: string;
    readonly startOffset: number;
    readonly tagName: string;
  }

  const stack: StackFrame[] = [];
  const topLevelCounts = new Map<string, number>();
  const len = xmlText.length;
  let i = 0;

  if (xmlText.charCodeAt(0) === 0xfeff) {
    i = 1;
  }

  const pushError = (
    kind: XmlDiagnosticKindV1,
    code: string,
    offset: number,
    message: string,
    path?: string,
  ) => {
    const pos = positionAt(xmlText, offset);
    errors.push({
      code,
      column: pos.column,
      kind,
      line: pos.line,
      message,
      ...(path ? { path } : {}),
    });
  };

  const hasPrefixBinding = (prefix: string): boolean => {
    if (prefix === "xml" || prefix === "xmlns") return true;
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      if (stack[s]!.nsBindings.has(prefix)) return true;
    }
    return false;
  };

  while (i < len) {
    const lt = xmlText.indexOf("<", i);
    const textChunk = lt < 0 ? xmlText.slice(i) : xmlText.slice(i, lt);
    if (stack.length === 0 && textChunk.trim().length > 0) {
      const nonWsOffset = i + textChunk.search(/\S/u);
      pushError(
        "syntax",
        "xml_text_outside_root",
        nonWsOffset,
        rootClosed
          ? "Unexpected character content after closing root element."
          : "Unexpected character content before root element.",
      );
      break;
    }
    if (lt < 0) break;
    i = lt;

    // Comment <!-- ... -->
    if (xmlText.startsWith("<!--", i)) {
      const close = xmlText.indexOf("-->", i + 4);
      if (close < 0) {
        pushError("syntax", "xml_unclosed_comment", i, "Unclosed XML comment.");
        break;
      }
      if (xmlText.slice(i + 4, close).includes("--")) {
        pushError(
          "syntax",
          "xml_invalid_comment",
          i + 4,
          "XML comments cannot contain '--'.",
        );
      }
      i = close + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (xmlText.startsWith("<![CDATA[", i)) {
      if (stack.length === 0) {
        pushError(
          "syntax",
          "xml_cdata_outside_root",
          i,
          "CDATA section is only valid inside the root element.",
        );
      }
      const close = xmlText.indexOf("]]>", i + 9);
      if (close < 0) {
        pushError("syntax", "xml_unclosed_cdata", i, "Unclosed CDATA section.");
        break;
      }
      i = close + 3;
      continue;
    }

    // DTD / ENTITY / ATTLIST / NOTATION declarations are forbidden locally.
    if (xmlText.startsWith("<!", i)) {
      const upperSlice = xmlText.slice(i, i + 16).toUpperCase();
      if (
        upperSlice.startsWith("<!DOCTYPE") ||
        upperSlice.startsWith("<!ENTITY") ||
        upperSlice.startsWith("<!ELEMENT") ||
        upperSlice.startsWith("<!ATTLIST") ||
        upperSlice.startsWith("<!NOTATION")
      ) {
        pushError(
          "security",
          "xml_dtd_forbidden",
          i,
          "DOCTYPE and entity declarations are disabled for local security.",
        );
      } else {
        pushError(
          "syntax",
          "xml_invalid_declaration",
          i,
          "Unsupported or malformed declaration starting with '<!'.",
        );
      }
      const gt = xmlText.indexOf(">", i + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }

    // Processing instruction <? ... ?>
    if (xmlText.startsWith("<?", i)) {
      const close = xmlText.indexOf("?>", i + 2);
      if (close < 0) {
        pushError(
          "syntax",
          "xml_unclosed_pi",
          i,
          "Unclosed XML processing instruction.",
        );
        break;
      }
      const piBody = xmlText.slice(i + 2, close).trim();
      const target = piBody.split(/\s+/u)[0] ?? "";
      if (target.toLowerCase() === "xml") {
        if (i > 1 || rootCount > 0) {
          pushError(
            "syntax",
            "xml_misplaced_declaration",
            i,
            "XML declaration must appear at the start of the document.",
          );
        }
        const encMatch = /\bencoding\s*=\s*(?:"([^"]+)"|'([^']+)')/iu.exec(
          piBody,
        );
        if (encMatch) {
          encoding = (encMatch[1] ?? encMatch[2] ?? "").trim();
          if (encoding && !/^utf-?8$/iu.test(encoding)) {
            warnings.push(
              `XML declares encoding "${encoding}"; content was read as UTF-8.`,
            );
          }
        }
      } else if (target.toLowerCase() === "xml-stylesheet") {
        pushError(
          "security",
          "xml_stylesheet_blocked",
          i,
          "Embedded <?xml-stylesheet?> transform instructions are blocked.",
        );
      }
      i = close + 2;
      continue;
    }

    // Closing tag </name>
    if (xmlText.startsWith("</", i)) {
      const closeStart = i;
      let cursor = i + 2;
      const nameStart = cursor;
      while (cursor < len && isNameChar(xmlText[cursor]!)) cursor += 1;
      const closeTag = xmlText.slice(nameStart, cursor);
      while (cursor < len && /\s/u.test(xmlText[cursor]!)) cursor += 1;
      if (!closeTag || cursor >= len || xmlText[cursor] !== ">") {
        pushError(
          "syntax",
          "xml_malformed_closing_tag",
          closeStart,
          `Malformed closing tag '${closeTag || "</>"}'.`,
        );
        const gt = xmlText.indexOf(">", closeStart + 2);
        i = gt >= 0 ? gt + 1 : len;
        continue;
      }
      const closeEnd = cursor + 1;
      const expected = stack[stack.length - 1];
      if (!expected) {
        pushError(
          "syntax",
          "xml_unexpected_closing_tag",
          closeStart,
          `Unexpected closing tag '</${closeTag}>' with no matching opening element.`,
        );
      } else if (expected.tagName !== closeTag) {
        pushError(
          "syntax",
          "xml_mismatched_closing_tag",
          closeStart,
          `Expected '</${expected.tagName}>' (opened at line ${expected.line}, column ${expected.column}) but found '</${closeTag}>'.`,
          expected.path,
        );
        // Unwind stack if an ancestor matches so later diagnostics stay useful
        const matchIdx = stack.findLastIndex((f) => f.tagName === closeTag);
        if (matchIdx >= 0) {
          while (stack.length - 1 >= matchIdx) {
            const popped = stack.pop()!;
            spans.push({
              attributes: popped.attributes,
              closeStartOffset:
                popped.tagName === closeTag ? closeStart : undefined,
              column: popped.column,
              depth: popped.depth,
              endOffset:
                popped.tagName === closeTag ? closeEnd : popped.openEndOffset,
              indexAmongSameTag: popped.indexAmongSameTag,
              line: popped.line,
              openEndOffset: popped.openEndOffset,
              path: popped.path,
              selfClosing: false,
              startOffset: popped.startOffset,
              tagName: popped.tagName,
            });
          }
          if (stack.length === 0) rootClosed = true;
        }
      } else {
        const popped = stack.pop()!;
        spans.push({
          attributes: popped.attributes,
          closeStartOffset: closeStart,
          column: popped.column,
          depth: popped.depth,
          endOffset: closeEnd,
          indexAmongSameTag: popped.indexAmongSameTag,
          line: popped.line,
          openEndOffset: popped.openEndOffset,
          path: popped.path,
          selfClosing: false,
          startOffset: popped.startOffset,
          tagName: popped.tagName,
        });
        if (stack.length === 0) rootClosed = true;
      }
      i = closeEnd;
      continue;
    }

    // Opening or self-closing tag <name ...>
    const startOffset = i;
    let cursor = i + 1;
    if (cursor >= len || !isNameStartChar(xmlText[cursor]!)) {
      pushError(
        "syntax",
        "xml_invalid_tag_start",
        startOffset,
        "Invalid '<' character or malformed element name (use '&lt;' inside text).",
      );
      i += 1;
      continue;
    }
    const nameStart = cursor;
    cursor += 1;
    while (cursor < len && isNameChar(xmlText[cursor]!)) cursor += 1;
    const tagName = xmlText.slice(nameStart, cursor);
    if (
      tagName.startsWith(":") ||
      tagName.endsWith(":") ||
      tagName.includes("::")
    ) {
      pushError(
        "syntax",
        "xml_invalid_qname",
        startOffset,
        `Invalid qualified element name '${tagName}'.`,
      );
    }

    elementCount += 1;
    if (elementCount > limits.maxNodes) {
      pushError(
        "security",
        "xml_too_many_nodes",
        startOffset,
        `XML exceeds maximum element limit (${limits.maxNodes}).`,
      );
      break;
    }

    if (stack.length === 0) {
      rootCount += 1;
      if (rootCount > 1) {
        pushError(
          "syntax",
          "xml_multiple_roots",
          startOffset,
          `Multiple root elements found ('${tagName}'); XML allows only one root element.`,
        );
      }
    }

    const attributes: Record<string, string> = {};
    const nsBindings = new Map<string, string>();
    let attrCount = 0;
    let selfClosing = false;
    let tagError = false;

    while (cursor < len) {
      while (cursor < len && /\s/u.test(xmlText[cursor]!)) cursor += 1;
      if (cursor >= len) {
        pushError(
          "syntax",
          "xml_unclosed_tag",
          startOffset,
          `Unclosed tag '<${tagName}>'.`,
        );
        tagError = true;
        break;
      }
      if (xmlText[cursor] === ">") {
        cursor += 1;
        break;
      }
      if (xmlText.startsWith("/>", cursor)) {
        selfClosing = true;
        cursor += 2;
        break;
      }
      if (xmlText[cursor] === "<") {
        pushError(
          "syntax",
          "xml_unclosed_tag",
          startOffset,
          `Missing '>' before next '<' while reading '<${tagName}>'.`,
        );
        tagError = true;
        break;
      }
      if (!isNameStartChar(xmlText[cursor]!)) {
        pushError(
          "syntax",
          "xml_invalid_attribute",
          cursor,
          `Invalid attribute syntax in '<${tagName}>'.`,
        );
        const gt = xmlText.indexOf(">", cursor);
        if (gt < 0) {
          tagError = true;
          cursor = len;
          break;
        }
        cursor = gt + 1;
        break;
      }
      const attrStart = cursor;
      while (cursor < len && isNameChar(xmlText[cursor]!)) cursor += 1;
      const attrName = xmlText.slice(attrStart, cursor);
      while (cursor < len && /\s/u.test(xmlText[cursor]!)) cursor += 1;
      if (xmlText[cursor] !== "=") {
        pushError(
          "syntax",
          "xml_attribute_missing_equals",
          attrStart,
          `Attribute '${attrName}' on '<${tagName}>' is missing '='.`,
        );
        const gt = xmlText.indexOf(">", cursor);
        if (gt < 0) {
          tagError = true;
          cursor = len;
          break;
        }
        cursor = gt + 1;
        break;
      }
      cursor += 1;
      while (cursor < len && /\s/u.test(xmlText[cursor]!)) cursor += 1;
      const quote = xmlText[cursor];
      if (quote !== '"' && quote !== "'") {
        pushError(
          "syntax",
          "xml_attribute_unquoted",
          cursor,
          `Attribute '${attrName}' on '<${tagName}>' must be quoted.`,
        );
        const gt = xmlText.indexOf(">", cursor);
        if (gt < 0) {
          tagError = true;
          cursor = len;
          break;
        }
        cursor = gt + 1;
        break;
      }
      cursor += 1;
      const valStart = cursor;
      const closeQuote = xmlText.indexOf(quote, cursor);
      if (closeQuote < 0) {
        pushError(
          "syntax",
          "xml_unterminated_attribute",
          attrStart,
          `Unterminated attribute value for '${attrName}' on '<${tagName}>'.`,
        );
        tagError = true;
        cursor = len;
        break;
      }
      const attrValue = xmlText.slice(valStart, closeQuote);
      if (attrValue.includes("<")) {
        pushError(
          "syntax",
          "xml_unescaped_lt_in_attribute",
          valStart + attrValue.indexOf("<"),
          `Attribute '${attrName}' cannot contain an unescaped '<'.`,
        );
      }
      cursor = closeQuote + 1;

      attrCount += 1;
      if (attrCount > limits.maxAttributesPerElement) {
        pushError(
          "security",
          "xml_too_many_attributes",
          attrStart,
          `Element '<${tagName}>' exceeds maximum attribute count (${limits.maxAttributesPerElement}).`,
        );
        break;
      }
      if (Object.hasOwn(attributes, attrName)) {
        pushError(
          "syntax",
          "xml_duplicate_attribute",
          attrStart,
          `Duplicate attribute '${attrName}' on '<${tagName}>'.`,
        );
      }
      attributes[attrName] = decodeBasicXmlEntities(attrValue);
      if (attrName === "xmlns") {
        if (!attrValue) {
          // XML 1.0 default namespace undeclaration is valid when empty
        } else {
          nsBindings.set("", attrValue);
          namespaces[""] = namespaces[""] ?? attrValue;
        }
      } else if (attrName.startsWith("xmlns:")) {
        const prefix = attrName.slice("xmlns:".length);
        if (!attrValue) {
          pushError(
            "syntax",
            "xml_empty_namespace_prefix",
            attrStart,
            `Namespace prefix 'xmlns:${prefix}' cannot bind to an empty URI in XML 1.0.`,
          );
        } else {
          const existingUri = namespaces[prefix];
          if (existingUri && existingUri !== attrValue) {
            warnings.push(
              `Namespace prefix '${prefix}' maps to multiple URIs ('${existingUri}' and '${attrValue}').`,
            );
          }
          nsBindings.set(prefix, attrValue);
          if (!namespaces[prefix]) namespaces[prefix] = attrValue;
        }
      }
    }

    const pos = positionAt(xmlText, startOffset);
    const parentFrame = stack[stack.length - 1];
    const counts = parentFrame ? parentFrame.childTagCounts : topLevelCounts;
    const siblingIndex = (counts.get(tagName) ?? 0) + 1;
    counts.set(tagName, siblingIndex);
    const currentPath = parentFrame
      ? `${parentFrame.path}/${tagName}[${siblingIndex}]`
      : `/${tagName}[${siblingIndex}]`;
    const depth = stack.length + 1;
    if (depth > maxDepth) maxDepth = depth;
    if (depth > limits.maxDepth) {
      pushError(
        "security",
        "xml_max_depth_exceeded",
        startOffset,
        `XML nesting depth (${depth}) exceeds maximum allowed depth (${limits.maxDepth}).`,
        currentPath,
      );
      break;
    }

    // Validate unbound namespace prefixes on element and attributes cleanly.
    const tagPrefix = prefixOf(tagName);
    if (
      tagPrefix &&
      !nsBindings.has(tagPrefix) &&
      !hasPrefixBinding(tagPrefix)
    ) {
      pushError(
        "syntax",
        "xml_unbound_prefix",
        startOffset,
        `Unbound namespace prefix '${tagPrefix}' on element '<${tagName}>'.`,
        currentPath,
      );
    }
    for (const attrName of Object.keys(attributes)) {
      if (attrName === "xmlns" || attrName.startsWith("xmlns:")) continue;
      const attrPrefix = prefixOf(attrName);
      if (
        attrPrefix &&
        !nsBindings.has(attrPrefix) &&
        !hasPrefixBinding(attrPrefix)
      ) {
        pushError(
          "syntax",
          "xml_unbound_attribute_prefix",
          startOffset,
          `Unbound namespace prefix '${attrPrefix}' on attribute '${attrName}'.`,
          currentPath,
        );
      }
    }

    const openEndOffset = cursor;
    if (selfClosing || tagError) {
      spans.push({
        attributes,
        closeStartOffset: undefined,
        column: pos.column,
        depth,
        endOffset: openEndOffset,
        indexAmongSameTag: siblingIndex,
        line: pos.line,
        openEndOffset,
        path: currentPath,
        selfClosing,
        startOffset,
        tagName,
      });
      if (stack.length === 0 && !tagError) rootClosed = true;
    } else {
      stack.push({
        attributes,
        childTagCounts: new Map(),
        column: pos.column,
        depth,
        indexAmongSameTag: siblingIndex,
        line: pos.line,
        nsBindings,
        openEndOffset,
        path: currentPath,
        startOffset,
        tagName,
      });
    }
    i = cursor;
  }

  for (let s = stack.length - 1; s >= 0; s -= 1) {
    const unclosed = stack[s]!;
    errors.push({
      code: "xml_unclosed_tag",
      column: unclosed.column,
      kind: "syntax",
      line: unclosed.line,
      message: `Unclosed element '<${unclosed.tagName}>'.`,
      path: unclosed.path,
    });
  }

  if (rootCount === 0 && errors.length === 0) {
    errors.push({
      code: "xml_missing_root",
      column: 1,
      kind: "syntax",
      line: 1,
      message: "XML document has no root element.",
    });
  }

  return {
    ...(encoding ? { encoding } : {}),
    errors,
    maxDepth,
    namespaces,
    spans,
    warnings,
  };
}

function decodeBasicXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/gu, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);/gu, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : "";
    })
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}

function isElementNode(node: XmlNode): node is XmlElement {
  return node.nodeType === NODE_TYPE_ELEMENT;
}

function buildXmlTreeNode(
  element: XmlElement,
  depth: number,
  counter: { count: number },
  maxDepth: number,
  maxNodes: number,
): XmlTreeNodeV1 | undefined {
  if (depth > maxDepth || counter.count >= maxNodes) return undefined;
  counter.count += 1;

  const attributes: Record<string, string> = {};
  const attrs = element.attributes;
  for (let i = 0; i < attrs.length; i += 1) {
    const attr = attrs.item(i);
    if (attr) attributes[attr.nodeName] = attr.nodeValue ?? "";
  }

  const children: XmlTreeNodeV1[] = [];
  const comments: string[] = [];
  const textParts: string[] = [];

  for (let child = element.firstChild; child; child = child.nextSibling) {
    if (isElementNode(child)) {
      const built = buildXmlTreeNode(
        child,
        depth + 1,
        counter,
        maxDepth,
        maxNodes,
      );
      if (built) children.push(built);
    } else if (
      child.nodeType === NODE_TYPE_TEXT ||
      child.nodeType === NODE_TYPE_CDATA
    ) {
      const value = child.nodeValue ?? "";
      if (value.trim()) textParts.push(value.trim());
    } else if (child.nodeType === NODE_TYPE_COMMENT) {
      const value = (child.nodeValue ?? "").trim();
      if (value) comments.push(value);
    }
  }

  const lineNumber = (element as unknown as { lineNumber?: number }).lineNumber;
  const nsUri = element.namespaceURI;

  return {
    attributes,
    children,
    ...(comments.length > 0 ? { comments } : {}),
    ...(typeof lineNumber === "number" && lineNumber > 0
      ? { line: lineNumber }
      : {}),
    name: element.tagName || element.nodeName,
    ...(nsUri && nsUri !== XML_BUILT_IN_NS && nsUri !== XMLNS_NS
      ? { namespaceUri: nsUri }
      : {}),
    ...(textParts.length > 0 ? { text: textParts.join(" ") } : {}),
  };
}

interface XsdSimpleTypeDef {
  readonly baseType?: string;
  readonly enumerations?: readonly string[];
  readonly maxInclusive?: number;
  readonly maxLength?: number;
  readonly minInclusive?: number;
  readonly minLength?: number;
  readonly pattern?: string;
}

interface XsdAttributeRule {
  readonly name: string;
  readonly simpleType?: XsdSimpleTypeDef;
  readonly typeName?: string;
  readonly use: "optional" | "prohibited" | "required";
}

interface XsdElementRule {
  readonly attributes: readonly XsdAttributeRule[];
  readonly choiceGroups?: readonly (readonly XsdElementRule[])[];
  readonly maxOccurs: number;
  readonly minOccurs: number;
  readonly mode: "all" | "choice" | "sequence" | "simple";
  readonly name: string;
  readonly sequence: readonly XsdElementRule[];
  readonly simpleType?: XsdSimpleTypeDef;
  readonly typeName?: string;
}

interface XsdSchemaModel {
  readonly complexTypes: ReadonlyMap<string, XsdElementRule>;
  readonly elements: ReadonlyMap<string, XsdElementRule>;
  readonly simpleTypes: ReadonlyMap<string, XsdSimpleTypeDef>;
  readonly targetNamespace?: string;
  readonly version?: string;
}

function childElements(
  parent: XmlElement,
  expectedLocal?: string,
): XmlElement[] {
  const out: XmlElement[] = [];
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (!isElementNode(child)) continue;
    if (expectedLocal) {
      const local = child.localName || localNameOf(child.nodeName);
      if (local !== expectedLocal) continue;
    }
    out.push(child);
  }
  return out;
}

function directChildText(el: XmlElement): string {
  const parts: string[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === NODE_TYPE_TEXT || c.nodeType === NODE_TYPE_CDATA) {
      parts.push(c.nodeValue ?? "");
    }
  }
  return parts.join("");
}

function checkPrimitiveXsdValue(
  typeName: string,
  value: string,
): string | undefined {
  const local = localNameOf(typeName);
  switch (local) {
    case "string":
    case "normalizedString":
    case "token":
    case "anyURI":
      return undefined;
    case "integer":
    case "int":
    case "long":
    case "short":
      return /^-?\d+$/u.test(value.trim())
        ? undefined
        : `Value '${value}' is not a valid xs:${local}.`;
    case "nonNegativeInteger":
      return /^\d+$/u.test(value.trim())
        ? undefined
        : `Value '${value}' must be a non-negative integer.`;
    case "positiveInteger":
      return /^[1-9]\d*$/u.test(value.trim())
        ? undefined
        : `Value '${value}' must be a positive integer.`;
    case "decimal":
    case "float":
    case "double":
      return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u.test(value.trim())
        ? undefined
        : `Value '${value}' is not a valid xs:${local}.`;
    case "boolean":
      return ["true", "false", "1", "0"].includes(value.trim())
        ? undefined
        : `Value '${value}' is not a valid xs:boolean.`;
    case "date":
      return /^\d{4}-\d{2}-\d{2}(?:Z|[+-]\d{2}:\d{2})?$/u.test(value.trim())
        ? undefined
        : `Value '${value}' is not a valid xs:date (YYYY-MM-DD).`;
    case "dateTime":
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?$/u.test(
        value.trim(),
      )
        ? undefined
        : `Value '${value}' is not a valid xs:dateTime.`;
    default:
      return undefined;
  }
}

function validateSimpleValue(
  value: string,
  typeName: string | undefined,
  inlineSimple: XsdSimpleTypeDef | undefined,
  schema: XsdSchemaModel,
): string | undefined {
  const def =
    inlineSimple ??
    (typeName ? schema.simpleTypes.get(localNameOf(typeName)) : undefined);
  const base = def?.baseType ?? typeName;
  if (base) {
    const primErr = checkPrimitiveXsdValue(base, value);
    if (primErr) return primErr;
  }
  if (!def) return undefined;
  const trimmed = value.trim();
  if (def.enumerations && def.enumerations.length > 0) {
    if (!def.enumerations.includes(trimmed)) {
      return `Value '${trimmed}' must be one of: ${def.enumerations.join(", ")}.`;
    }
  }
  if (def.pattern) {
    try {
      const re = new RegExp(`^(?:${def.pattern})$`, "u");
      if (!re.test(value)) {
        return `Value '${value}' does not match XSD pattern '${def.pattern}'.`;
      }
    } catch {
      return `Invalid XSD regex pattern '${def.pattern}'.`;
    }
  }
  if (def.minLength !== undefined && value.length < def.minLength) {
    return `Value '${value}' is shorter than minLength ${def.minLength}.`;
  }
  if (def.maxLength !== undefined && value.length > def.maxLength) {
    return `Value '${value}' exceeds maxLength ${def.maxLength}.`;
  }
  if (def.minInclusive !== undefined) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < def.minInclusive) {
      return `Value '${trimmed}' must be >= ${def.minInclusive}.`;
    }
  }
  if (def.maxInclusive !== undefined) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num > def.maxInclusive) {
      return `Value '${trimmed}' must be <= ${def.maxInclusive}.`;
    }
  }
  return undefined;
}

function isLocalSchemaLocationSafe(location: string): boolean {
  const trimmed = location.trim();
  if (!trimmed) return false;
  if (/^(?:https?|ftp|file):/iu.test(trimmed)) return false;
  if (trimmed.includes("..") || trimmed.startsWith("/")) return false;
  return true;
}

function validateXmlAgainstXsd(
  root: XmlElement,
  xsdText: string,
  options: {
    readonly schemaMap?: Readonly<Record<string, string>>;
    readonly schemaName?: string;
    readonly schemaVersion?: string;
  },
): {
  readonly diagnostics: readonly XmlDiagnosticV1[];
  readonly schemaName?: string;
  readonly schemaVersion?: string;
  readonly unsupportedConstructs?: readonly string[];
} {
  const diagnostics: XmlDiagnosticV1[] = [];
  const xsdScan = scanXmlStructure(xsdText, XML_LIMITS);
  if (xsdScan.errors.length > 0) {
    diagnostics.push({
      code: "xsd_malformed",
      kind: "schema",
      message: `Local XSD schema is not valid XML: ${xsdScan.errors[0]!.message}`,
    });
    return { diagnostics };
  }

  let xsdDoc;
  try {
    xsdDoc = new DOMParser({ onError: () => {} }).parseFromString(
      xsdText,
      "text/xml",
    );
  } catch {
    diagnostics.push({
      code: "xsd_parse_failed",
      kind: "schema",
      message: "Local XSD schema could not be parsed.",
    });
    return { diagnostics };
  }

  const xsdRoot = xsdDoc.documentElement;
  if (
    !xsdRoot ||
    (xsdRoot.localName || localNameOf(xsdRoot.nodeName)) !== "schema" ||
    (xsdRoot.namespaceURI && xsdRoot.namespaceURI !== XSD_NS)
  ) {
    diagnostics.push({
      code: "xsd_invalid_root",
      kind: "schema",
      message: "Schema document must use W3C XML Schema <xs:schema> root.",
    });
    return { diagnostics };
  }

  const schemaDocs: XmlElement[] = [xsdRoot];
  const queue: XmlElement[] = [xsdRoot];
  const visitedSchemas = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of childElements(current)) {
      const local = child.localName || localNameOf(child.nodeName);
      if (local !== "import" && local !== "include") continue;
      const loc = child.getAttribute("schemaLocation") ?? "";
      if (!isLocalSchemaLocationSafe(loc)) {
        diagnostics.push({
          code: "xsd_external_import_forbidden",
          kind: "security",
          message: `External or path-escaping XSD schemaLocation '${loc}' is forbidden.`,
        });
        return { diagnostics };
      }
      const resolved = options.schemaMap?.[loc];
      if (!resolved) {
        diagnostics.push({
          code: "xsd_unresolved_local_import",
          kind: "schema",
          message: `Referenced local XSD '${loc}' is not in approved local schema map.`,
        });
        return { diagnostics };
      }
      if (visitedSchemas.has(loc)) continue;
      visitedSchemas.add(loc);
      const impScan = scanXmlStructure(resolved, XML_LIMITS);
      if (impScan.errors.length > 0) {
        diagnostics.push({
          code: "xsd_malformed_import",
          kind: "schema",
          message: `Included local XSD '${loc}' is malformed.`,
        });
        return { diagnostics };
      }
      const impDoc = new DOMParser({ onError: () => {} }).parseFromString(
        resolved,
        "text/xml",
      );
      if (impDoc.documentElement) {
        schemaDocs.push(impDoc.documentElement);
        queue.push(impDoc.documentElement);
      }
    }
  }

  const targetNamespace = xsdRoot.getAttribute("targetNamespace") || undefined;
  const xsdVersion =
    options.schemaVersion ?? (xsdRoot.getAttribute("version") || undefined);
  const schemaName = options.schemaName ?? "local-xsd";

  const simpleTypes = new Map<string, XsdSimpleTypeDef>();
  const complexTypes = new Map<string, XsdElementRule>();
  const elements = new Map<string, XsdElementRule>();

  const parseSimpleTypeEl = (stEl: XmlElement): XsdSimpleTypeDef => {
    const restr = childElements(stEl, "restriction")[0];
    if (!restr) return {};
    const baseType = restr.getAttribute("base") || undefined;
    const enumerations = childElements(restr, "enumeration")
      .map((e) => e.getAttribute("value") ?? "")
      .filter((v) => v.length > 0);
    const pattern =
      childElements(restr, "pattern")[0]?.getAttribute("value") || undefined;
    const minIncRaw = childElements(restr, "minInclusive")[0]?.getAttribute(
      "value",
    );
    const maxIncRaw = childElements(restr, "maxInclusive")[0]?.getAttribute(
      "value",
    );
    const minLenRaw = childElements(restr, "minLength")[0]?.getAttribute(
      "value",
    );
    const maxLenRaw = childElements(restr, "maxLength")[0]?.getAttribute(
      "value",
    );
    return {
      ...(baseType ? { baseType } : {}),
      ...(enumerations.length > 0 ? { enumerations } : {}),
      ...(pattern ? { pattern } : {}),
      ...(minIncRaw !== undefined &&
      minIncRaw !== null &&
      Number.isFinite(Number(minIncRaw))
        ? { minInclusive: Number(minIncRaw) }
        : {}),
      ...(maxIncRaw !== undefined &&
      maxIncRaw !== null &&
      Number.isFinite(Number(maxIncRaw))
        ? { maxInclusive: Number(maxIncRaw) }
        : {}),
      ...(minLenRaw !== undefined &&
      minLenRaw !== null &&
      Number.isFinite(Number(minLenRaw))
        ? { minLength: Number(minLenRaw) }
        : {}),
      ...(maxLenRaw !== undefined &&
      maxLenRaw !== null &&
      Number.isFinite(Number(maxLenRaw))
        ? { maxLength: Number(maxLenRaw) }
        : {}),
    };
  };

  const parseAttrEl = (attrEl: XmlElement): XsdAttributeRule => {
    const name = attrEl.getAttribute("name") ?? "";
    const typeName = attrEl.getAttribute("type") || undefined;
    const rawUse = attrEl.getAttribute("use") ?? "optional";
    const use =
      rawUse === "required" || rawUse === "prohibited" ? rawUse : "optional";
    const inlineSt = childElements(attrEl, "simpleType")[0];
    return {
      name,
      ...(inlineSt ? { simpleType: parseSimpleTypeEl(inlineSt) } : {}),
      ...(typeName ? { typeName } : {}),
      use,
    };
  };

  const parseComplexTypeEl = (
    ctEl: XmlElement,
    name: string,
    minOccurs: number,
    maxOccurs: number,
  ): XsdElementRule => {
    const seq = childElements(ctEl, "sequence")[0];
    const all = childElements(ctEl, "all")[0];
    const choice = childElements(ctEl, "choice")[0];
    const sc = childElements(ctEl, "simpleContent")[0];
    const scExt = sc ? childElements(sc, "extension")[0] : undefined;

    const container = seq ?? all ?? choice;
    const mode: XsdElementRule["mode"] = seq
      ? "sequence"
      : all
        ? "all"
        : choice
          ? "choice"
          : "simple";
    const childRules = container
      ? childElements(container, "element").map(parseElementEl)
      : [];
    const attrs = [
      ...childElements(ctEl, "attribute").map(parseAttrEl),
      ...(scExt ? childElements(scExt, "attribute").map(parseAttrEl) : []),
    ];
    const typeName = scExt?.getAttribute("base") || undefined;

    return {
      attributes: attrs,
      maxOccurs,
      minOccurs,
      mode,
      name,
      sequence: childRules,
      ...(typeName ? { typeName } : {}),
    };
  };

  const parseElementEl = (el: XmlElement): XsdElementRule => {
    const ref = el.getAttribute("ref");
    const name = el.getAttribute("name") ?? (ref ? localNameOf(ref) : "");
    const typeName = el.getAttribute("type") || undefined;
    const minRaw = el.getAttribute("minOccurs");
    const maxRaw = el.getAttribute("maxOccurs");
    const minOccurs =
      minRaw !== null && minRaw !== "" && Number.isFinite(Number(minRaw))
        ? Math.max(0, Number(minRaw))
        : 1;
    const maxOccurs =
      maxRaw === "unbounded"
        ? Number.POSITIVE_INFINITY
        : maxRaw !== null && maxRaw !== "" && Number.isFinite(Number(maxRaw))
          ? Math.max(0, Number(maxRaw))
          : 1;

    const inlineComplex = childElements(el, "complexType")[0];
    if (inlineComplex) {
      return parseComplexTypeEl(inlineComplex, name, minOccurs, maxOccurs);
    }
    const inlineSimple = childElements(el, "simpleType")[0];
    return {
      attributes: [],
      maxOccurs,
      minOccurs,
      mode: "simple",
      name,
      sequence: [],
      ...(inlineSimple ? { simpleType: parseSimpleTypeEl(inlineSimple) } : {}),
      ...(typeName ? { typeName } : {}),
    };
  };

  for (const docEl of schemaDocs) {
    for (const st of childElements(docEl, "simpleType")) {
      const name = st.getAttribute("name");
      if (name) simpleTypes.set(name, parseSimpleTypeEl(st));
    }
    for (const ct of childElements(docEl, "complexType")) {
      const name = ct.getAttribute("name");
      if (name) complexTypes.set(name, parseComplexTypeEl(ct, name, 1, 1));
    }
    for (const el of childElements(docEl, "element")) {
      const rule = parseElementEl(el);
      if (rule.name) elements.set(rule.name, rule);
    }
  }

  const schemaModel: XsdSchemaModel = {
    complexTypes,
    elements,
    simpleTypes,
    ...(targetNamespace ? { targetNamespace } : {}),
    ...(xsdVersion ? { version: xsdVersion } : {}),
  };

  const rootLocal = root.localName || localNameOf(root.nodeName);
  const rootRule = elements.get(rootLocal);
  if (!rootRule) {
    diagnostics.push({
      code: "xsd_unknown_root_element",
      kind: "schema",
      message: `Root element '<${rootLocal}>' is not declared in schema '${schemaName}'.`,
      path: `/${rootLocal}`,
    });
    return {
      diagnostics,
      schemaName,
      ...(xsdVersion ? { schemaVersion: xsdVersion } : {}),
    };
  }

  if (targetNamespace && root.namespaceURI !== targetNamespace) {
    diagnostics.push({
      code: "xsd_namespace_mismatch",
      kind: "schema",
      message: `Root element namespace '${root.namespaceURI ?? "(none)"}' does not match targetNamespace '${targetNamespace}'.`,
      path: `/${rootLocal}`,
    });
  }

  const validateElement = (
    el: XmlElement,
    rule: XsdElementRule,
    path: string,
  ): void => {
    const namedComplex = rule.typeName
      ? schemaModel.complexTypes.get(localNameOf(rule.typeName))
      : undefined;
    const effective = namedComplex ?? rule;

    // Validate declared attributes
    const declaredAttrs = new Map(
      effective.attributes.map((a) => [a.name, a] as const),
    );
    for (const attrRule of effective.attributes) {
      const hasAttr = el.hasAttribute(attrRule.name);
      if (attrRule.use === "required" && !hasAttr) {
        diagnostics.push({
          code: "xsd_missing_attribute",
          kind: "schema",
          message: `Missing required attribute '${attrRule.name}' on '${path}'.`,
          path,
        });
      } else if (attrRule.use === "prohibited" && hasAttr) {
        diagnostics.push({
          code: "xsd_prohibited_attribute",
          kind: "schema",
          message: `Prohibited attribute '${attrRule.name}' present on '${path}'.`,
          path,
        });
      }
    }

    const attrs = el.attributes;
    for (let a = 0; a < attrs.length; a += 1) {
      const attr = attrs.item(a);
      if (!attr) continue;
      if (attr.nodeName === "xmlns" || attr.nodeName.startsWith("xmlns:")) {
        continue;
      }
      if (attr.namespaceURI === "http://www.w3.org/2001/XMLSchema-instance") {
        continue;
      }
      const attrRule = declaredAttrs.get(attr.nodeName);
      if (!attrRule) {
        diagnostics.push({
          code: "xsd_unexpected_attribute",
          kind: "schema",
          message: `Unexpected attribute '${attr.nodeName}' on '${path}'.`,
          path,
        });
        continue;
      }
      const err = validateSimpleValue(
        attr.nodeValue ?? "",
        attrRule.typeName,
        attrRule.simpleType,
        schemaModel,
      );
      if (err) {
        diagnostics.push({
          code: "xsd_attribute_value_invalid",
          kind: "schema",
          message: `Invalid attribute '${attr.nodeName}' on '${path}': ${err}`,
          path,
        });
      }
    }

    const children = childElements(el);
    if (effective.mode === "simple" && effective.sequence.length === 0) {
      if (children.length > 0) {
        diagnostics.push({
          code: "xsd_unexpected_children",
          kind: "schema",
          message: `Element '${path}' has simple type and cannot contain child elements.`,
          path,
        });
        return;
      }
      const err = validateSimpleValue(
        directChildText(el),
        effective.typeName ?? rule.typeName,
        effective.simpleType ?? rule.simpleType,
        schemaModel,
      );
      if (err) {
        diagnostics.push({
          code: "xsd_element_value_invalid",
          kind: "schema",
          message: `Invalid value for '${path}': ${err}`,
          path,
        });
      }
      return;
    }

    // Complex child model: sequence / all / choice
    const ruleByChildName = new Map(
      effective.sequence.map((r) => [r.name, r] as const),
    );
    const seenCounts = new Map<string, number>();
    let seqCursor = 0;

    for (const child of children) {
      const cName = child.localName || localNameOf(child.nodeName);
      const childRule =
        ruleByChildName.get(cName) ?? schemaModel.elements.get(cName);
      if (!childRule || !ruleByChildName.has(cName)) {
        diagnostics.push({
          code: "xsd_unexpected_element",
          kind: "schema",
          message: `Unexpected child element '<${cName}>' inside '${path}'.`,
          path: `${path}/${cName}`,
        });
        continue;
      }
      if (effective.mode === "sequence") {
        while (
          seqCursor < effective.sequence.length &&
          effective.sequence[seqCursor]!.name !== cName
        ) {
          const skipped = effective.sequence[seqCursor]!;
          const skippedSeen = seenCounts.get(skipped.name) ?? 0;
          if (skippedSeen < skipped.minOccurs) {
            diagnostics.push({
              code: "xsd_missing_element",
              kind: "schema",
              message: `Missing required element '<${skipped.name}>' inside '${path}' (expected before '<${cName}>').`,
              path: `${path}/${skipped.name}`,
            });
          }
          seqCursor += 1;
        }
        if (seqCursor >= effective.sequence.length) {
          diagnostics.push({
            code: "xsd_sequence_order",
            kind: "schema",
            message: `Child element '<${cName}>' inside '${path}' is out of sequence.`,
            path: `${path}/${cName}`,
          });
          continue;
        }
      }

      const nextCount = (seenCounts.get(cName) ?? 0) + 1;
      seenCounts.set(cName, nextCount);
      if (nextCount > childRule.maxOccurs) {
        diagnostics.push({
          code: "xsd_max_occurs_exceeded",
          kind: "schema",
          message: `Element '<${cName}>' inside '${path}' occurs more than maxOccurs (${childRule.maxOccurs}).`,
          path: `${path}/${cName}[${nextCount}]`,
        });
      }
      validateElement(child, childRule, `${path}/${cName}[${nextCount}]`);
    }

    if (effective.mode === "choice") {
      const matchedChoices = effective.sequence.filter(
        (r) => (seenCounts.get(r.name) ?? 0) > 0,
      );
      if (matchedChoices.length !== 1) {
        diagnostics.push({
          code: "xsd_choice_violation",
          kind: "schema",
          message: `Element '${path}' must contain exactly one choice from: ${effective.sequence.map((r) => r.name).join(", ")}.`,
          path,
        });
      }
    } else {
      for (const r of effective.sequence) {
        const count = seenCounts.get(r.name) ?? 0;
        if (count < r.minOccurs) {
          diagnostics.push({
            code: "xsd_missing_element",
            kind: "schema",
            message: `Element '${path}' requires at least ${r.minOccurs} '<${r.name}>' element(s), found ${count}.`,
            path: `${path}/${r.name}`,
          });
        }
      }
    }
  };

  validateElement(root, rootRule, `/${rootLocal}`);

  // Unknown constraints must fail closed even when a later XSD revision
  // introduces a construct the subset validator has never seen.
  const supportedTags = new Set([
    "schema",
    "import",
    "include",
    "element",
    "attribute",
    "complexType",
    "simpleType",
    "simpleContent",
    "extension",
    "sequence",
    "all",
    "choice",
    "restriction",
    "enumeration",
    "pattern",
    "minInclusive",
    "maxInclusive",
    "minLength",
    "maxLength",
  ]);
  const primitives = new Set([
    "string",
    "normalizedString",
    "token",
    "anyURI",
    "integer",
    "int",
    "long",
    "short",
    "nonNegativeInteger",
    "positiveInteger",
    "decimal",
    "float",
    "double",
    "boolean",
    "date",
    "dateTime",
  ]);
  const unsupportedFound = new Set<string>();
  const scanUnsupported = (el: XmlElement) => {
    const local = el.localName || localNameOf(el.nodeName);
    if (local === "annotation") return;
    for (const name of ["type", "base"]) {
      const type = el.getAttribute(name);
      if (type) {
        const ref = localNameOf(type);
        if (
          !primitives.has(ref) &&
          !complexTypes.has(ref) &&
          !simpleTypes.has(ref)
        )
          unsupportedFound.add(type);
      }
    }
    for (const name of ["fixed", "nillable", "abstract", "default"])
      if (el.hasAttribute(name)) unsupportedFound.add(name);
    if (!supportedTags.has(local)) {
      unsupportedFound.add(`xs:${local}`);
    }
    if (el.getAttribute("substitutionGroup")) {
      unsupportedFound.add("substitutionGroup");
    }
    if (local === "complexType" && el.getAttribute("mixed") === "true") {
      unsupportedFound.add('complexType[@mixed="true"]');
    }
    for (const kid of childElements(el)) {
      scanUnsupported(kid);
    }
  };
  for (const sDoc of schemaDocs) {
    scanUnsupported(sDoc);
  }
  const unsupportedConstructs = [...unsupportedFound].sort();

  return {
    diagnostics,
    schemaName,
    ...(unsupportedConstructs.length > 0 ? { unsupportedConstructs } : {}),
    ...(xsdVersion ? { schemaVersion: xsdVersion } : {}),
  };
}

function evaluateInvoiceXmlRules(root: XmlElement): readonly XmlDiagnosticV1[] {
  const diagnostics: XmlDiagnosticV1[] = [];
  const collectInvoices = (el: XmlElement): XmlElement[] => {
    const local = (el.localName || localNameOf(el.nodeName)).toLowerCase();
    if (local === "invoice") return [el];
    const found: XmlElement[] = [];
    for (const child of childElements(el)) {
      found.push(...collectInvoices(child));
    }
    return found;
  };

  const invoices = collectInvoices(root);
  const seenIds = new Set<string>();

  invoices.forEach((invoice, idx) => {
    const path = invoices.length > 1 ? `/invoice[${idx + 1}]` : "/invoice";
    const idChild = childElements(invoice).find((c) => {
      const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
      return n === "id" || n === "invoiceid" || n === "number";
    });
    const invoiceId = (
      invoice.getAttribute("id") || (idChild ? directChildText(idChild) : "")
    ).trim();
    if (invoiceId) {
      if (seenIds.has(invoiceId)) {
        diagnostics.push({
          code: "invoice_duplicate_id",
          kind: "business_rule",
          message: `Duplicate invoice identifier '${invoiceId}'.`,
          path,
        });
      }
      seenIds.add(invoiceId);
    }

    const totalEl = childElements(invoice).find((c) => {
      const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
      return n === "total" || n === "totalamount" || n === "grandtotal";
    });
    if (!totalEl) return;
    const declaredTotal = Number(directChildText(totalEl).trim());
    if (!Number.isFinite(declaredTotal)) {
      diagnostics.push({
        code: "invoice_invalid_total",
        kind: "business_rule",
        message: `Invoice total '${directChildText(totalEl).trim()}' is not a valid number.`,
        path: `${path}/total`,
      });
      return;
    }

    const itemsContainer = childElements(invoice).find((c) => {
      const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
      return n === "items" || n === "lines" || n === "lineitems";
    });
    const lineEls = childElements(itemsContainer ?? invoice).filter((c) => {
      const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
      return n === "item" || n === "line" || n === "lineitem";
    });
    if (lineEls.length === 0) return;

    let computedSum = 0;
    let comparableCount = 0;
    for (const line of lineEls) {
      const lineKids = childElements(line);
      const amountEl = lineKids.find((c) => {
        const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
        return n === "amount" || n === "linetotal" || n === "subtotal";
      });
      if (amountEl) {
        const val = Number(directChildText(amountEl).trim());
        if (Number.isFinite(val)) {
          computedSum += val;
          comparableCount += 1;
          continue;
        }
      }
      const qtyEl = lineKids.find((c) => {
        const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
        return n === "quantity" || n === "qty";
      });
      const priceEl = lineKids.find((c) => {
        const n = (c.localName || localNameOf(c.nodeName)).toLowerCase();
        return n === "unitprice" || n === "price";
      });
      if (qtyEl && priceEl) {
        const qty = Number(directChildText(qtyEl).trim());
        const unitPrice = Number(directChildText(priceEl).trim());
        if (Number.isFinite(qty) && Number.isFinite(unitPrice)) {
          computedSum += qty * unitPrice;
          comparableCount += 1;
        }
      }
    }

    if (
      comparableCount === lineEls.length &&
      Math.abs(declaredTotal - computedSum) > 0.01
    ) {
      diagnostics.push({
        code: "invoice_total_mismatch",
        kind: "business_rule",
        message: `Invoice total ${declaredTotal.toFixed(2)} does not match line-item sum ${computedSum.toFixed(2)}.`,
        path: `${path}/total`,
      });
    }
  });

  return diagnostics;
}

/**
 * Parses UTF-8 XML strictly and distinguishes well-formedness, local XSD
 * conformance, and business-rule checks. Never resolves DTDs or remote schemas.
 */
export function parseAndValidateXml(
  xmlText: string,
  options?: ParseAndValidateXmlOptionsV1,
): XmlValidationReportV1 {
  const maxBytes = options?.maxBytes ?? XML_LIMITS.maxBytes;
  const maxDepth = options?.maxDepth ?? XML_LIMITS.maxDepth;
  const maxNodes = options?.maxNodes ?? XML_LIMITS.maxNodes;
  const maxAttributesPerElement =
    options?.maxAttributesPerElement ?? XML_LIMITS.maxAttributesPerElement;

  const byteLength = Buffer.byteLength(xmlText, "utf8");
  if (byteLength > maxBytes) {
    return {
      elementCount: 0,
      errors: [
        {
          code: "xml_too_large",
          kind: "security",
          message: `XML document (${byteLength} bytes) exceeds maximum allowed size (${maxBytes} bytes).`,
        },
      ],
      maxDepth: 0,
      namespaces: {},
      schemaStatus: "not_applied",
      status: "malformed",
      warnings: [],
      wellFormed: false,
    };
  }

  if (!xmlText.trim()) {
    return {
      elementCount: 0,
      errors: [
        {
          code: "xml_empty",
          column: 1,
          kind: "syntax",
          line: 1,
          message: "XML document is empty.",
        },
      ],
      maxDepth: 0,
      namespaces: {},
      schemaStatus: "not_applied",
      status: "malformed",
      warnings: [],
      wellFormed: false,
    };
  }

  const scan = scanXmlStructure(xmlText, {
    maxAttributesPerElement,
    maxDepth,
    maxNodes,
  });

  const errors: XmlDiagnosticV1[] = [...scan.errors];
  const warnings: string[] = [...scan.warnings];
  const hasBlockingSyntaxOrSecurity = errors.some(
    (e) => e.kind === "syntax" || e.kind === "security",
  );

  let domErrors = 0;
  let parsedDoc;
  if (!hasBlockingSyntaxOrSecurity) {
    try {
      parsedDoc = new DOMParser({
        onError: (level, msg) => {
          domErrors += 1;
          errors.push({
            code: level === "fatalError" ? "xml_fatal_syntax" : "xml_syntax",
            kind: "syntax",
            message: msg.trim(),
          });
        },
      }).parseFromString(xmlText, "text/xml");
    } catch (error) {
      domErrors += 1;
      errors.push({
        code: "xml_parse_failed",
        kind: "syntax",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const root = parsedDoc?.documentElement ?? undefined;
  const wellFormed =
    !hasBlockingSyntaxOrSecurity && domErrors === 0 && Boolean(root);

  let tree: XmlTreeNodeV1 | undefined;
  const counter = { count: 0 };
  if (wellFormed && root) {
    tree = buildXmlTreeNode(root, 1, counter, maxDepth, maxNodes);
  }

  let schemaStatus: XmlValidationReportV1["schemaStatus"] = "not_applied";
  let schemaName = options?.schemaName;
  let schemaVersion = options?.schemaVersion;

  let unsupportedConstructs: readonly string[] | undefined;
  if (wellFormed && root && options?.xsd) {
    const xsdResult = validateXmlAgainstXsd(root, options.xsd, {
      ...(options.schemaMap ? { schemaMap: options.schemaMap } : {}),
      ...(options.schemaName ? { schemaName: options.schemaName } : {}),
      ...(options.schemaVersion
        ? { schemaVersion: options.schemaVersion }
        : {}),
    });
    schemaName = xsdResult.schemaName ?? schemaName;
    schemaVersion = xsdResult.schemaVersion ?? schemaVersion;
    errors.push(...xsdResult.diagnostics);
    schemaStatus = xsdResult.diagnostics.length === 0 ? "valid" : "invalid";
    if (
      xsdResult.unsupportedConstructs &&
      xsdResult.unsupportedConstructs.length > 0
    ) {
      if (schemaStatus === "valid") schemaStatus = "partial";
      unsupportedConstructs = xsdResult.unsupportedConstructs;
      warnings.push(
        `Unsupported XSD construct(s) disclosed cleanly (not enforced by local validator): ${xsdResult.unsupportedConstructs.join(", ")}.`,
      );
    }
  }

  if (wellFormed && root && options?.checkInvoiceBusinessRules) {
    errors.push(...evaluateInvoiceXmlRules(root));
  }

  const rootNamespace = root?.namespaceURI || undefined;

  return {
    elementCount: wellFormed ? counter.count : scan.spans.length,
    ...(scan.encoding ? { encoding: scan.encoding } : {}),
    errors,
    maxDepth: scan.maxDepth,
    namespaces: scan.namespaces,
    ...(root ? { rootElement: root.tagName || root.nodeName } : {}),
    ...(rootNamespace &&
    rootNamespace !== XML_BUILT_IN_NS &&
    rootNamespace !== XMLNS_NS
      ? { rootNamespace }
      : {}),
    ...(schemaName ? { schemaName } : {}),
    schemaStatus,
    ...(schemaVersion ? { schemaVersion } : {}),
    status: wellFormed ? "well_formed" : "malformed",
    ...(tree ? { tree } : {}),
    ...(unsupportedConstructs ? { unsupportedConstructs } : {}),
    warnings,
    wellFormed,
  };
}

function normalizeElementLookupPath(path: string): string {
  const trimmed = path.trim().replace(/^\.?\/*/u, "");
  return trimmed
    .split(/[/.]/u)
    .filter(Boolean)
    .map((segment) => (/\[\d+\]$/u.test(segment) ? segment : `${segment}[1]`))
    .join("/");
}

function findSpanByPath(
  spans: readonly ScannedSpan[],
  requestedPath: string,
): ScannedSpan | undefined {
  const normalizedTarget = normalizeElementLookupPath(requestedPath);
  if (!normalizedTarget) return undefined;
  return spans.find((span) => span.path.slice(1) === normalizedTarget);
}

function formatLineDiff(before: string, after: string): string {
  if (before === after) return "";
  const oldLines = before.split(/\r?\n/u);
  const newLines = after.split(/\r?\n/u);
  const diff: string[] = [];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i += 1) {
    const o = oldLines[i];
    const n = newLines[i];
    if (o === n) continue;
    if (o !== undefined) diff.push(`- ${i + 1}: ${o}`);
    if (n !== undefined) diff.push(`+ ${i + 1}: ${n}`);
    if (diff.length >= 40) {
      diff.push("...");
      break;
    }
  }
  return diff.join("\n");
}

/**
 * Safely applies targeted edits to well-formed XML while preserving existing
 * comments, namespaces, attributes, encoding declaration, and element order.
 * Re-parses and re-validates the result; leaves `originalXml` untouched on error.
 */
export function editXmlDocument(
  originalXml: string,
  operations: readonly XmlEditOperationV1[],
  options?: ParseAndValidateXmlOptionsV1,
): XmlEditResultV1 {
  const initialValidation = parseAndValidateXml(originalXml, options);
  if (!initialValidation.wellFormed) {
    return {
      changed: false,
      diff: "",
      ok: false,
      validation: initialValidation,
      xml: originalXml,
    };
  }
  if (operations.length === 0) {
    return {
      changed: false,
      diff: "",
      ok:
        initialValidation.schemaStatus !== "invalid" &&
        initialValidation.schemaStatus !== "partial" &&
        !initialValidation.errors.some((e) => e.kind === "business_rule"),
      validation: initialValidation,
      xml: originalXml,
    };
  }

  let current = originalXml;
  for (const op of operations) {
    const scan = scanXmlStructure(current, XML_LIMITS);
    if (scan.errors.length > 0) {
      return {
        changed: false,
        diff: formatLineDiff(originalXml, current),
        ok: false,
        validation: parseAndValidateXml(current, options),
        xml: originalXml,
      };
    }

    if (op.op === "set_element_text") {
      const target = findSpanByPath(scan.spans, op.path);
      if (!target) {
        return {
          changed: false,
          diff: "",
          ok: false,
          validation: {
            ...initialValidation,
            errors: [
              {
                code: "xml_edit_target_not_found",
                kind: "syntax",
                message: `XML element path '${op.path}' was not found.`,
                path: op.path,
              },
            ],
            status: "malformed",
            wellFormed: false,
          },
          xml: originalXml,
        };
      }
      const encoded = escapeXmlText(op.value);
      if (target.selfClosing) {
        const expandedOpen =
          current.slice(target.startOffset, target.openEndOffset - 2) + ">";
        current =
          current.slice(0, target.startOffset) +
          expandedOpen +
          encoded +
          `</${target.tagName}>` +
          current.slice(target.endOffset);
      } else if (target.closeStartOffset !== undefined) {
        current =
          current.slice(0, target.openEndOffset) +
          encoded +
          current.slice(target.closeStartOffset);
      }
    } else if (op.op === "set_attribute") {
      const target = findSpanByPath(scan.spans, op.path);
      if (!target) {
        return {
          changed: false,
          diff: "",
          ok: false,
          validation: {
            ...initialValidation,
            errors: [
              {
                code: "xml_edit_target_not_found",
                kind: "syntax",
                message: `XML element path '${op.path}' was not found.`,
                path: op.path,
              },
            ],
            status: "malformed",
            wellFormed: false,
          },
          xml: originalXml,
        };
      }
      const openTag = current.slice(target.startOffset, target.openEndOffset);
      const attrRegex = new RegExp(
        `(\\s${op.name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\s*=\\s*)(?:"[^"]*"|'[^']*')`,
        "u",
      );
      const safeVal = escapeXmlAttr(op.value);
      const updatedOpen = attrRegex.test(openTag)
        ? openTag.replace(attrRegex, `$1"${safeVal}"`)
        : target.selfClosing
          ? `${openTag.slice(0, -2)} ${op.name}="${safeVal}"/>`
          : `${openTag.slice(0, -1)} ${op.name}="${safeVal}">`;
      current =
        current.slice(0, target.startOffset) +
        updatedOpen +
        current.slice(target.openEndOffset);
    } else if (op.op === "add_element") {
      const parent = findSpanByPath(scan.spans, op.parentPath);
      if (!parent) {
        return {
          changed: false,
          diff: "",
          ok: false,
          validation: {
            ...initialValidation,
            errors: [
              {
                code: "xml_edit_target_not_found",
                kind: "syntax",
                message: `XML parent path '${op.parentPath}' was not found.`,
                path: op.parentPath,
              },
            ],
            status: "malformed",
            wellFormed: false,
          },
          xml: originalXml,
        };
      }
      const attrs = op.attributes
        ? Object.entries(op.attributes)
            .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
            .join("")
        : "";
      const childXml =
        op.text !== undefined
          ? `<${op.tag}${attrs}>${escapeXmlText(op.text)}</${op.tag}>`
          : `<${op.tag}${attrs}/>`;
      if (parent.selfClosing) {
        const openNoClose = current.slice(
          parent.startOffset,
          parent.openEndOffset - 2,
        );
        current =
          current.slice(0, parent.startOffset) +
          `${openNoClose}>\n  ${childXml}\n</${parent.tagName}>` +
          current.slice(parent.endOffset);
      } else if (parent.closeStartOffset !== undefined) {
        const parentLineStart = current.lastIndexOf("\n", parent.startOffset);
        const parentIndent =
          parentLineStart >= 0
            ? (/^([ \t]*)/u.exec(current.slice(parentLineStart + 1))?.[1] ?? "")
            : "";
        const childIndent = `${parentIndent}  `;
        const insertionPoint = (() => {
          if (op.afterTag) {
            const prefix = `${parent.path}/${op.afterTag}[`;
            const matches = scan.spans.filter(
              (s) => s.depth === parent.depth + 1 && s.path.startsWith(prefix),
            );
            const last = matches[matches.length - 1];
            if (last) return last.endOffset;
          }
          return parent.closeStartOffset!;
        })();
        const insertBeforeClose = insertionPoint === parent.closeStartOffset;
        const formatted = insertBeforeClose
          ? `${childIndent}${childXml}\n${parentIndent}`
          : `\n${childIndent}${childXml}`;
        current =
          current.slice(0, insertionPoint) +
          formatted +
          current.slice(insertionPoint);
      }
    } else if (op.op === "remove_element") {
      const target = findSpanByPath(scan.spans, op.path);
      if (!target) {
        return {
          changed: false,
          diff: "",
          ok: false,
          validation: {
            ...initialValidation,
            errors: [
              {
                code: "xml_edit_target_not_found",
                kind: "syntax",
                message: `XML element path '${op.path}' was not found.`,
                path: op.path,
              },
            ],
            status: "malformed",
            wellFormed: false,
          },
          xml: originalXml,
        };
      }
      let cutStart = target.startOffset;
      const lineStart = current.lastIndexOf("\n", target.startOffset - 1);
      if (
        lineStart >= 0 &&
        /^[ \t]*$/u.test(current.slice(lineStart + 1, target.startOffset))
      ) {
        cutStart = lineStart;
      }
      current = current.slice(0, cutStart) + current.slice(target.endOffset);
    } else if (op.op === "replace_text") {
      if (op.find && current.includes(op.find)) {
        current = current.split(op.find).join(op.replace);
      }
    }
  }

  const nextValidation = parseAndValidateXml(current, options);
  const diff = formatLineDiff(originalXml, current);
  const ok =
    nextValidation.wellFormed &&
    nextValidation.schemaStatus !== "invalid" &&
    nextValidation.schemaStatus !== "partial" &&
    !nextValidation.errors.some((e) => e.kind === "business_rule");

  return {
    changed: current !== originalXml && ok,
    diff,
    ok,
    validation: nextValidation,
    xml: ok ? current : originalXml,
  };
}
