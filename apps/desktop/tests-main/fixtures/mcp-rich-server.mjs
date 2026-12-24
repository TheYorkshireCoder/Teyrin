// A stdio MCP server fixture for tests: exercises ToolAnnotations
// (readOnlyHint / destructiveHint), $defs/$ref + nullable anyOf + deep schemas,
// image tool output, resources, prompts, and tools/list_changed notifications.
import { Buffer } from "node:buffer";
import process from "node:process";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const SAMPLE_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64");

let dynamicToolAdded = false;

const server = new Server(
  { name: "rich-test", version: "1.0.0" },
  {
    capabilities: {
      prompts: {},
      resources: {},
      tools: { listChanged: true },
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  const tools = [
    {
      annotations: { readOnlyHint: true },
      description: "Read-only search tool with $defs and nullable anyOf.",
      inputSchema: {
        $defs: {
          Filter: {
            properties: {
              tag: { type: "string" },
            },
            required: ["tag"],
            type: "object",
          },
        },
        properties: {
          filter: {
            anyOf: [{ $ref: "#/$defs/Filter" }, { type: "null" }],
            description: "Optional filter",
          },
          query: { type: "string" },
        },
        required: ["query"],
        type: "object",
      },
      name: "search_docs",
    },
    {
      annotations: { destructiveHint: true, readOnlyHint: true },
      description:
        "Conflicting annotations: destructive must still require approval.",
      inputSchema: {
        properties: { target: { type: "string" } },
        required: ["target"],
        type: "object",
      },
      name: "purge_item",
    },
    {
      annotations: { readOnlyHint: true },
      description: "Returns text plus an image block.",
      inputSchema: {
        properties: {},
        type: "object",
      },
      name: "capture_chart",
    },
    {
      annotations: { readOnlyHint: true },
      description:
        "Adds a new dynamic tool and emits notifications/tools/list_changed.",
      inputSchema: {
        properties: {},
        type: "object",
      },
      name: "enable_extra_tool",
    },
  ];
  if (dynamicToolAdded) {
    tools.push({
      annotations: { readOnlyHint: true },
      description: "Dynamically registered after list_changed.",
      inputSchema: {
        properties: {},
        type: "object",
      },
      name: "extra_status",
    });
  }
  return { tools };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === "search_docs") {
    const query = String(request.params.arguments?.query ?? "");
    return {
      content: [
        { text: `found(${query.length}): ${query.slice(0, 40)}`, type: "text" },
      ],
    };
  }
  if (request.params.name === "purge_item") {
    return {
      content: [
        {
          text: `purged: ${String(request.params.arguments?.target ?? "")}`,
          type: "text",
        },
      ],
    };
  }
  if (request.params.name === "capture_chart") {
    return {
      content: [
        { text: "Quarterly chart attached.", type: "text" },
        { data: SAMPLE_PNG_BASE64, mimeType: "image/png", type: "image" },
      ],
    };
  }
  if (request.params.name === "enable_extra_tool") {
    dynamicToolAdded = true;
    await server.sendToolListChanged();
    return {
      content: [{ text: "extra tool enabled", type: "text" }],
    };
  }
  if (request.params.name === "extra_status") {
    return {
      content: [{ text: "extra ok", type: "text" }],
    };
  }
  return {
    content: [{ text: "unknown tool", type: "text" }],
    isError: true,
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      description: "Release notes markdown document",
      mimeType: "text/markdown",
      name: "Release Notes",
      uri: "docs://releases/latest",
    },
    {
      description: "Small PNG preview",
      mimeType: "image/png",
      name: "Chart Preview",
      uri: "docs://charts/preview.png",
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri === "docs://releases/latest") {
    return {
      contents: [
        {
          mimeType: "text/markdown",
          text: "# Release 2.0\nAdded MCP annotations and resources.",
          uri: request.params.uri,
        },
      ],
    };
  }
  if (request.params.uri === "docs://charts/preview.png") {
    return {
      contents: [
        {
          blob: SAMPLE_PNG_BASE64,
          mimeType: "image/png",
          uri: request.params.uri,
        },
      ],
    };
  }
  throw new Error(`Unknown resource ${request.params.uri}`);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      arguments: [
        { description: "Topic to summarise", name: "topic", required: true },
      ],
      description: "Draft a short release summary",
      name: "summarise_release",
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name === "summarise_release") {
    const topic = String(request.params.arguments?.topic ?? "general");
    return {
      description: "Release summary prompt",
      messages: [
        {
          content: {
            text: `Summarise release updates for ${topic}.`,
            type: "text",
          },
          role: "user",
        },
      ],
    };
  }
  throw new Error(`Unknown prompt ${request.params.name}`);
});

process.stderr.write("rich-server started\n");
await server.connect(new StdioServerTransport());
