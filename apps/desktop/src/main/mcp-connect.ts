import type {
  McpClientV1,
  McpConnectAuthOptionsV1,
  McpPromptV1,
  McpResourceV1,
  McpServerCapabilitiesV1,
  McpServerConfigV1,
  McpToolInfoV1,
} from "./mcp-hub.js";
import {
  McpOAuthReauthError,
  createPinnedPublicHttpsFetch,
} from "./mcp-oauth.js";

/*
 * Starts or reaches one MCP server with the official SDK. Only the SDK's
 * client modules are loaded; its server frameworks are never imported.
 *
 * A local server is the owner's own command. It gets the SDK's minimal
 * default environment (PATH, HOME and similar, nothing secret) plus the
 * variables the owner set for it, never Teyrin's own environment.
 *
 * Stdio stderr is piped into a bounded, secret-redacted rolling ring buffer
 * so crash and startup diagnostics are preserved without leaking secrets or
 * spamming Teyrin's own console.
 */

export const MAX_MCP_STDERR_BYTES = 8_192;
const STDERR_FLUSH_WAIT_MS = 100;

export interface StderrRingBufferV1 {
  append(chunk: Buffer | string): void;
  read(): string;
}

/** Rolling UTF-8 ring buffer that caps stored stderr and redacts known secrets. */
export function createStderrRingBuffer(
  maxBytes = MAX_MCP_STDERR_BYTES,
  secrets: readonly string[] = [],
): StderrRingBufferV1 {
  const activeSecrets = secrets.filter((secret) => secret.length >= 4);
  let text = "";

  const redact = (value: string): string => {
    let result = value;
    for (const secret of activeSecrets) {
      result = result.split(secret).join("[secret]");
    }
    return result;
  };

  return {
    append(chunk) {
      const piece = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (!piece) return;
      text = redact(text + piece);
      const encoded = Buffer.from(text, "utf8");
      if (encoded.byteLength > maxBytes) {
        // Trim from the front to stay strictly within maxBytes.
        text = encoded.subarray(encoded.byteLength - maxBytes).toString("utf8");
        // Drop any leading replacement char from splitting a multi-byte sequence.
        text = text.replace(/^\uFFFD+/u, "");
      }
    },
    read() {
      return redact(text);
    },
  };
}

export async function connectMcpServer(
  config: McpServerConfigV1,
  authOptions?: McpConnectAuthOptionsV1,
): Promise<McpClientV1> {
  const [{ Client }, stdio, http, mcpTypes] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const client = new Client({ name: "Teyrin", version: "1.0.0" });
  const listChangedListeners = new Set<() => void>();
  client.setNotificationHandler(
    mcpTypes.ToolListChangedNotificationSchema,
    () => {
      for (const listener of listChangedListeners) {
        try {
          listener();
        } catch {
          // A failing listener must never crash the transport loop.
        }
      }
    },
  );

  let stderrBuffer: StderrRingBufferV1 | undefined;

  if (config.transport === "stdio") {
    stderrBuffer = createStderrRingBuffer(
      MAX_MCP_STDERR_BYTES,
      Object.values(config.env ?? {}),
    );
    const transport = new stdio.StdioClientTransport({
      args: [...(config.args ?? [])],
      command: config.command ?? "",
      ...(config.cwd ? { cwd: config.cwd } : {}),
      env: { ...stdio.getDefaultEnvironment(), ...(config.env ?? {}) },
      // Piped into a bounded, redacted ring buffer for crash/startup diagnostics.
      stderr: "pipe",
    });
    const stderrStream = transport.stderr;
    let stderrFinished = false;
    let resolveStderrDone: (() => void) | undefined;
    const stderrDone = new Promise<void>((resolve) => {
      resolveStderrDone = resolve;
    });
    if (stderrStream) {
      stderrStream.on("data", (chunk: Buffer | string) => {
        stderrBuffer?.append(chunk);
      });
      const finish = () => {
        stderrFinished = true;
        resolveStderrDone?.();
      };
      stderrStream.once("end", finish);
      stderrStream.once("close", finish);
      stderrStream.once("error", finish);
    } else {
      stderrFinished = true;
      resolveStderrDone?.();
    }

    try {
      await client.connect(transport);
    } catch (error) {
      if (!stderrFinished) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          stderrDone,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, STDERR_FLUSH_WAIT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
      }
      await transport.close().catch(() => undefined);
      const captured = stderrBuffer.read().trim();
      if (captured) {
        const baseMessage =
          error instanceof Error && error.message
            ? error.message
            : "The server could not be started.";
        const snippet = captured.replace(/\s+/gu, " ").slice(-400);
        const enriched = new Error(
          `${baseMessage} (stderr: ${snippet})`,
        ) as Error & { stderr?: string };
        enriched.stderr = captured;
        throw enriched;
      }
      throw error;
    }
  } else {
    const serverUrl = new URL(config.url ?? "");
    const hostname = serverUrl.hostname.toLowerCase();
    const isLoopback = ["127.0.0.1", "[::1]", "::1", "localhost"].includes(
      hostname,
    );
    const baseFetch: typeof fetch = isLoopback
      ? fetch
      : createPinnedPublicHttpsFetch({
          allowRedirects: false,
          ...(authOptions?.dnsLookup
            ? { dnsLookup: authOptions.dnsLookup }
            : {}),
        });
    const isOAuth = config.authMode === "oauth";
    let transportFetch: typeof fetch = (input, init) =>
      baseFetch(input, { ...init, redirect: "error" });
    if (isOAuth) {
      const getToken = authOptions?.getOAuthAccessToken;
      if (!getToken) {
        throw new McpOAuthReauthError("Sign in to this MCP server to connect.");
      }
      // Verify we have a valid (or freshly refreshed) token before opening the
      // HTTP transport so missing/expired sessions fail cleanly as needs_reauth.
      await getToken(config.id);
      transportFetch = async (input, init) => {
        const accessToken = await getToken(config.id);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${accessToken}`);
        const response = await baseFetch(input, {
          ...init,
          headers,
          redirect: "error",
        });
        if (response.status === 401) {
          if (authOptions?.forceRefreshOAuthAccessToken) {
            let refreshedToken: string | undefined;
            try {
              refreshedToken = await authOptions.forceRefreshOAuthAccessToken(
                config.id,
              );
            } catch {
              refreshedToken = undefined;
            }
            if (refreshedToken && refreshedToken !== accessToken) {
              await response.body?.cancel().catch(() => undefined);
              const retryHeaders = new Headers(init?.headers);
              retryHeaders.set("Authorization", `Bearer ${refreshedToken}`);
              const retryResponse = await baseFetch(input, {
                ...init,
                headers: retryHeaders,
                redirect: "error",
              });
              if (retryResponse.status !== 401) {
                return retryResponse;
              }
            }
          }
          authOptions?.onUnauthorized?.(config.id);
          throw new McpOAuthReauthError(
            "The MCP server rejected your session. Sign in again to reconnect.",
          );
        }
        return response;
      };
    }
    await client.connect(
      new http.StreamableHTTPClientTransport(serverUrl, {
        fetch: transportFetch,
        requestInit: {
          headers: { ...(config.headers ?? {}) },
          redirect: "error",
        },
      }),
    );
  }

  return {
    callTool: async (params, options) =>
      (await client.callTool(
        { arguments: { ...params.arguments }, name: params.name },
        undefined,
        {
          timeout: options.timeout,
          ...(options.signal ? { signal: options.signal } : {}),
        },
      )) as Awaited<ReturnType<McpClientV1["callTool"]>>,
    close: () => client.close(),
    getPrompt: async (params, options) => {
      const result = await client.getPrompt(
        {
          name: params.name,
          ...(params.arguments ? { arguments: { ...params.arguments } } : {}),
        },
        {
          ...(options?.timeout ? { timeout: options.timeout } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      return {
        ...(result.description ? { description: result.description } : {}),
        messages: result.messages.map((message) => ({
          content: message.content as Record<string, unknown>,
          role: message.role,
        })),
      };
    },
    getServerCapabilities: (): McpServerCapabilitiesV1 => {
      const caps = client.getServerCapabilities();
      return {
        prompts: Boolean(caps?.prompts),
        resources: Boolean(caps?.resources),
        tools: caps?.tools !== undefined ? Boolean(caps.tools) : false,
      };
    },
    getStderr: () => stderrBuffer?.read() ?? "",
    listPrompts: async () => {
      const prompts: McpPromptV1[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const listed = await client.listPrompts(cursor ? { cursor } : {});
        for (const prompt of listed.prompts) {
          prompts.push({
            ...(prompt.arguments
              ? {
                  arguments: prompt.arguments.map((arg) => ({
                    ...(arg.description
                      ? { description: arg.description }
                      : {}),
                    name: arg.name,
                    ...(arg.required !== undefined
                      ? { required: arg.required }
                      : {}),
                  })),
                }
              : {}),
            ...(prompt.description ? { description: prompt.description } : {}),
            name: prompt.name,
          });
        }
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      return { prompts };
    },
    listResources: async () => {
      const resources: McpResourceV1[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 5; page++) {
        const listed = await client.listResources(cursor ? { cursor } : {});
        for (const resource of listed.resources) {
          resources.push({
            ...(resource.description
              ? { description: resource.description }
              : {}),
            ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
            name: resource.name,
            ...(resource.size !== undefined ? { size: resource.size } : {}),
            uri: resource.uri,
          });
        }
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      return { resources };
    },
    listTools: async () => {
      const tools: McpToolInfoV1[] = [];
      let cursor: string | undefined;
      // A few pages at most; the hub keeps only the first tools anyway.
      for (let page = 0; page < 5; page++) {
        const listed = await client.listTools(cursor ? { cursor } : {});
        for (const tool of listed.tools) {
          tools.push({
            ...(tool.annotations
              ? { annotations: { ...tool.annotations } }
              : {}),
            ...(tool.description ? { description: tool.description } : {}),
            inputSchema: tool.inputSchema,
            name: tool.name,
          });
        }
        cursor = listed.nextCursor;
        if (!cursor) break;
      }
      return { tools };
    },
    onToolsListChanged: (listener) => {
      listChangedListeners.add(listener);
    },
    readResource: async (params, options) => {
      const read = await client.readResource(
        { uri: params.uri },
        {
          ...(options?.timeout ? { timeout: options.timeout } : {}),
          ...(options?.signal ? { signal: options.signal } : {}),
        },
      );
      return {
        contents: read.contents.map((entry) => ({
          ...("blob" in entry && typeof entry.blob === "string"
            ? { blob: entry.blob }
            : {}),
          ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
          ...("text" in entry && typeof entry.text === "string"
            ? { text: entry.text }
            : {}),
          uri: entry.uri,
        })),
      };
    },
  };
}
