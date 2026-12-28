import {
  DOMParser,
  XMLSerializer,
  type Document as XmlDocument,
  type Element as XmlElement,
} from "@xmldom/xmldom";
import { strFromU8, strToU8, unzipSync } from "fflate";

import { DocumentPlanError } from "./plan.js";
import { NS, XML_HEADER } from "./xml.js";

/* An Office file opened as its parts, and the XML in them. */

const MAX_ENTRIES = 2_048;
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;

export function openPackage(bytes: Uint8Array): Record<string, Uint8Array> {
  let total = 0;
  let count = 0;
  const parts = unzipSync(bytes, {
    filter: (file) => {
      count += 1;
      total += file.originalSize;
      if (count > MAX_ENTRIES || total > MAX_EXPANDED_BYTES)
        throw new DocumentPlanError("That file is too large to edit.");
      return true;
    },
  });
  if (Object.keys(parts).some((name) => /vbaProject\.bin$/iu.test(name)))
    throw new DocumentPlanError("Files with macros cannot be edited.");
  return parts;
}

export function readXml(
  parts: Record<string, Uint8Array>,
  name: string,
): XmlDocument {
  const part = parts[name];
  if (!part) throw new DocumentPlanError(`The file is missing ${name}.`);
  return new DOMParser().parseFromString(strFromU8(part), "text/xml");
}

export function writeXml(
  parts: Record<string, Uint8Array>,
  name: string,
  document: XmlDocument,
): void {
  const serialised = new XMLSerializer().serializeToString(document);
  parts[name] = strToU8(
    serialised.startsWith("<?xml") ? serialised : XML_HEADER + serialised,
  );
}

export function children(
  element: XmlElement | XmlDocument,
  localName: string,
): XmlElement[] {
  const result: XmlElement[] = [];
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1 && (node as XmlElement).localName === localName)
      result.push(node as XmlElement);
  }
  return result;
}

export function descendants(
  element: XmlElement | XmlDocument,
  namespace: string,
  localName: string,
): XmlElement[] {
  return Array.from(
    element.getElementsByTagNameNS(namespace, localName),
  ) as XmlElement[];
}

export function fragment(
  document: XmlDocument,
  xml: string,
  namespaces: string,
): XmlElement[] {
  const wrapper = new DOMParser().parseFromString(
    `<root ${namespaces}>${xml}</root>`,
    "text/xml",
  );
  const nodes: XmlElement[] = [];
  for (
    let node = wrapper.documentElement!.firstChild;
    node;
    node = node.nextSibling
  ) {
    if (node.nodeType === 1)
      nodes.push(document.importNode(node, true) as XmlElement);
  }
  return nodes;
}

export function relationshipTargets(
  parts: Record<string, Uint8Array>,
  relsName: string,
  baseDirectory: string,
): Map<string, string> {
  const targets = new Map<string, string>();
  if (!parts[relsName]) return targets;
  for (const relationship of descendants(
    readXml(parts, relsName),
    NS.packageRelationships,
    "Relationship",
  )) {
    const target = relationship.getAttribute("Target") ?? "";
    if (relationship.getAttribute("TargetMode") === "External") continue;
    targets.set(
      relationship.getAttribute("Id") ?? "",
      resolvePath(baseDirectory, target),
    );
  }
  return targets;
}

export function resolvePath(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const segments = base ? base.split("/") : [];
  for (const segment of target.split("/")) {
    if (segment === "..") segments.pop();
    else if (segment !== ".") segments.push(segment);
  }
  return segments.join("/");
}

export function nextRelationshipId(rels: XmlDocument): string {
  let highest = 0;
  for (const relationship of descendants(
    rels,
    NS.packageRelationships,
    "Relationship",
  )) {
    const number = Number(
      /^rId(\d+)$/u.exec(relationship.getAttribute("Id") ?? "")?.[1] ?? 0,
    );
    highest = Math.max(highest, number);
  }
  return `rId${highest + 1}`;
}

export function addRelationship(
  rels: XmlDocument,
  type: string,
  target: string,
): string {
  const id = nextRelationshipId(rels);
  const element = rels.createElementNS(NS.packageRelationships, "Relationship");
  element.setAttribute("Id", id);
  element.setAttribute("Type", type);
  element.setAttribute("Target", target);
  rels.documentElement!.appendChild(element);
  return id;
}

export function addOverride(
  parts: Record<string, Uint8Array>,
  partName: string,
  contentType: string,
): void {
  const types = readXml(parts, "[Content_Types].xml");
  const element = types.createElementNS(NS.contentTypes, "Override");
  element.setAttribute("PartName", partName);
  element.setAttribute("ContentType", contentType);
  types.documentElement!.appendChild(element);
  writeXml(parts, "[Content_Types].xml", types);
}

export function removeOverride(
  parts: Record<string, Uint8Array>,
  partName: string,
): void {
  const types = readXml(parts, "[Content_Types].xml");
  for (const element of descendants(types, NS.contentTypes, "Override")) {
    if (element.getAttribute("PartName") === partName)
      element.parentNode?.removeChild(element);
  }
  writeXml(parts, "[Content_Types].xml", types);
}

/**
 * Sets `<w:updateFields w:val="true"/>` in `word/settings.xml` so Microsoft
 * Word refreshes Tables of Contents and field values automatically on open.
 */
export function ensureUpdateFieldsOnOpen(
  parts: Record<string, Uint8Array>,
): void {
  const settingsPart = "word/settings.xml";
  if (parts[settingsPart]) {
    const doc = readXml(parts, settingsPart);
    const root = doc.documentElement;
    if (!root) return;
    const existing = children(root, "updateFields")[0];
    if (existing) {
      existing.setAttributeNS(NS.wordprocessing, "w:val", "true");
    } else {
      const node = doc.createElementNS(NS.wordprocessing, "w:updateFields");
      node.setAttributeNS(NS.wordprocessing, "w:val", "true");
      root.appendChild(node);
    }
    writeXml(parts, settingsPart, doc);
    return;
  }
  parts[settingsPart] = strToU8(
    `${XML_HEADER}<w:settings xmlns:w="${NS.wordprocessing}"><w:updateFields w:val="true"/></w:settings>`,
  );
  addOverride(
    parts,
    "/word/settings.xml",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml",
  );
  const relsName = "word/_rels/document.xml.rels";
  if (parts[relsName]) {
    const rels = readXml(parts, relsName);
    const hasSettingsRel = descendants(
      rels,
      NS.packageRelationships,
      "Relationship",
    ).some((rel) =>
      (rel.getAttribute("Target") ?? "").endsWith("settings.xml"),
    );
    if (!hasSettingsRel) {
      addRelationship(
        rels,
        `${NS.officeRelationships}/settings`,
        "settings.xml",
      );
      writeXml(parts, relsName, rels);
    }
  }
}
