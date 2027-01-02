import type { TrustedChatToolV1 } from "@teyrin/chat-runtime" with {
  "resolution-mode": "import",
};
import type { JsonObject, JsonValue } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

/*
 * The document tools describe every option for covers, brands, charts and
 * diagrams: about three quarters of all the tool text sent with a chat, read
 * by the model before it can answer "write my nan a birthday message". Unless
 * the talk is of documents, the same tools are offered with only the everyday
 * parts of a document. Nothing is taken away: they can still make and edit
 * every kind of file, and mentioning a document brings the full set back.
 */

const EVERYDAY_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "heading",
  "paragraph",
  "quote",
  "bullets",
  "numbered",
  "table",
  "key_value",
  "page_break",
  "diagram",
  "image",
]);
const EVERYDAY_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  "caption",
  "imageId",
  "altText",
  "diagramType",
  "steps",
  "columns",
  "fields",
  "items",
  "level",
  "rows",
  "text",
  "title",
  "type",
]);
const EVERYDAY_SLIDE_FIELDS: ReadonlySet<string> = new Set([
  "body",
  "bullets",
  "notes",
  "subtitle",
  "title",
]);
const EVERYDAY_SHEET_FIELDS: ReadonlySet<string> = new Set([
  "columns",
  "name",
  "rows",
]);
const EVERYDAY_CREATE_FIELDS: ReadonlySet<string> = new Set([
  "blocks",
  "content",
  "kind",
  "language",
  "sheets",
  "slides",
  "sourceHtmlArtifactId",
  "subtitle",
  "title",
]);
const EVERYDAY_CREATE_DESCRIPTION =
  "Create a Word document, PDF, PowerPoint deck, Excel workbook or text file. Use blocks for Word and PDF, slides for presentations, sheets for spreadsheets and content for text files. For layouts and sections use schematic diagram steps with shape, bounds and short label. Use layers for assemblies, process for sequences, and image blocks with imageId for existing pictures. For a PDF using HTML styles and inline drawings, use kind=pdf with complete HTML in content or an existing sourceHtmlArtifactId. When asked for PDF, return a PDF. Use documents.edit for supported Office edits. Write in the person's language.";

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keeps only the named properties of an object schema, never a required one. */
function keepProperties(
  schema: JsonObject,
  keep: ReadonlySet<string>,
): JsonObject {
  const properties = schema["properties"];
  if (!isObject(properties)) return schema;
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).filter(
        ([name]) => keep.has(name) || required.includes(name),
      ),
    ),
  };
}

function leanItems(
  schema: JsonValue | undefined,
  keep: ReadonlySet<string>,
): JsonValue | undefined {
  if (!isObject(schema) || !isObject(schema["items"])) return schema;
  return { ...schema, items: keepProperties(schema["items"], keep) };
}

function leanBlocks(schema: JsonValue | undefined): JsonValue | undefined {
  const lean = leanItems(schema, EVERYDAY_BLOCK_FIELDS);
  if (!isObject(lean) || !isObject(lean["items"])) return lean;
  const properties = lean["items"]["properties"];
  if (!isObject(properties) || !isObject(properties["type"])) return lean;
  const types = properties["type"]["enum"];
  if (!Array.isArray(types)) return lean;
  return {
    ...lean,
    items: {
      ...lean["items"],
      properties: {
        ...properties,
        type: {
          ...properties["type"],
          enum: types.filter(
            (type) =>
              typeof type === "string" && EVERYDAY_BLOCK_TYPES.has(type),
          ),
        },
      },
    },
  };
}

function leanNestedContent(properties: JsonObject): JsonObject {
  const blocks = leanBlocks(properties["blocks"]);
  const sheets = leanItems(properties["sheets"], EVERYDAY_SHEET_FIELDS);
  const slides = leanItems(properties["slides"], EVERYDAY_SLIDE_FIELDS);
  const sheetPlan = isObject(properties["sheetPlan"])
    ? keepProperties(properties["sheetPlan"], EVERYDAY_SHEET_FIELDS)
    : undefined;
  return {
    ...properties,
    ...(blocks !== undefined ? { blocks } : {}),
    ...(sheetPlan !== undefined ? { sheetPlan } : {}),
    ...(sheets !== undefined ? { sheets } : {}),
    ...(slides !== undefined ? { slides } : {}),
  };
}

function leanCreateSchema(schema: JsonObject): JsonObject {
  const kept = keepProperties(schema, EVERYDAY_CREATE_FIELDS);
  return isObject(kept["properties"])
    ? { ...kept, properties: leanNestedContent(kept["properties"]) }
    : kept;
}

function leanEditSchema(schema: JsonObject): JsonObject {
  const properties = schema["properties"];
  if (!isObject(properties)) return schema;
  const operations = properties["operations"];
  if (!isObject(operations) || !isObject(operations["items"])) return schema;
  const fields = operations["items"]["properties"];
  if (!isObject(fields)) return schema;
  return {
    ...schema,
    properties: {
      ...properties,
      operations: {
        ...operations,
        items: {
          ...operations["items"],
          properties: leanNestedContent(fields),
        },
      },
    },
  };
}

/** Offers the document tools with their everyday options only. */
export function withLeanDocumentTools(
  tools: readonly TrustedChatToolV1[],
): TrustedChatToolV1[] {
  return tools.map((tool) => {
    if (tool.name === "documents.create") {
      return {
        ...tool,
        definition: {
          ...tool.definition,
          description: EVERYDAY_CREATE_DESCRIPTION,
          inputSchema: leanCreateSchema(tool.definition.inputSchema),
        },
      };
    }
    if (tool.name === "documents.edit") {
      return {
        ...tool,
        definition: {
          ...tool.definition,
          inputSchema: leanEditSchema(tool.definition.inputSchema),
        },
      };
    }
    return tool;
  });
}
