import { useState } from "react";
import type { FormEvent } from "react";

import { errorMessage } from "../../types/app";

export interface CustomConnectorDrawerProps {
  readonly onAdded: (server: McpServerView) => Promise<void> | void;
  readonly onClose: () => void;
  readonly onStatusMessage: (message: string | null) => void;
}

function parseArgs(raw: string): readonly string[] {
  return raw.trim().split(/\s+/u).filter(Boolean);
}

function parseKeyValueLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export function CustomConnectorDrawer({
  onAdded,
  onClose,
  onStatusMessage,
}: CustomConnectorDrawerProps) {
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [httpAuthMode, setHttpAuthMode] = useState<"oauth" | "token">("oauth");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [needsToken, setNeedsToken] = useState(false);
  const [command, setCommand] = useState("");
  const [argsDraft, setArgsDraft] = useState("");
  const [envDraft, setEnvDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const mcp = window.teyrin?.mcp;
    if (!mcp) {
      setErrorText("Custom MCP connectors are unavailable in this build.");
      return;
    }

    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorText("Enter a connector name (e.g. Coros, FieldRadar, Pocket).");
      return;
    }

    if (transport === "http") {
      const trimmedUrl = url.trim();
      if (httpAuthMode === "oauth") {
        if (!/^https:\/\//iu.test(trimmedUrl)) {
          setErrorText(
            "Browser sign-in (OAuth) requires a valid URL starting with https://.",
          );
          return;
        }
        if (!mcp.connectOAuth) {
          setErrorText("Browser sign-in (OAuth) is unavailable in this build.");
          return;
        }
        setBusy(true);
        setErrorText(null);
        onStatusMessage(null);
        try {
          const trimmedClientId = clientId.trim();
          const result = await mcp.connectOAuth({
            name: trimmedName,
            url: trimmedUrl,
            ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
          });
          const servers = (await mcp.list?.()) ?? [];
          const server: McpServerView = servers.find(
            (item) =>
              (result && "serverId" in result && item.id === result.serverId) ||
              item.name === trimmedName ||
              item.target === trimmedUrl,
          ) ?? {
            enabled: true,
            envNames: [],
            headerNames: [],
            id:
              (result && "serverId" in result && result.serverId) ||
              trimmedName,
            name: trimmedName,
            status: "ready",
            target: trimmedUrl,
            tools: [],
            transport: "http",
          };
          onStatusMessage(`${server.name} connected via browser sign-in.`);
          await onAdded(server);
          onClose();
        } catch (error) {
          setErrorText(
            errorMessage(
              error,
              "Could not sign in to this remote MCP connector.",
            ),
          );
        } finally {
          setBusy(false);
        }
        return;
      }

      if (!/^https?:\/\//iu.test(trimmedUrl)) {
        setErrorText("Enter a valid remote MCP URL starting with https://.");
        return;
      }
      if (!mcp.add) {
        setErrorText("Custom MCP connectors are unavailable in this build.");
        return;
      }
      setBusy(true);
      setErrorText(null);
      onStatusMessage(null);
      try {
        // A token is typed in Teyrin's secure key window, never here.
        const server = needsToken
          ? await (mcp.addWithToken
              ? mcp.addWithToken({ name: trimmedName, url: trimmedUrl })
              : Promise.reject(
                  new Error("Secure token entry is unavailable in this build."),
                ))
          : await mcp.add({
              name: trimmedName,
              transport: "http",
              url: trimmedUrl,
            });
        onStatusMessage(`${server.name} added to your active connectors.`);
        await onAdded(server);
        onClose();
      } catch (error) {
        setErrorText(
          errorMessage(error, "Could not add this remote MCP connector."),
        );
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!mcp.add) {
      setErrorText("Custom MCP connectors are unavailable in this build.");
      return;
    }

    const trimmedCmd = command.trim();
    if (!trimmedCmd) {
      setErrorText("Enter the local command to start this MCP server.");
      return;
    }
    setBusy(true);
    setErrorText(null);
    onStatusMessage(null);
    try {
      const args = parseArgs(argsDraft);
      const env = parseKeyValueLines(envDraft);
      const server = await mcp.add({
        name: trimmedName,
        transport: "stdio",
        command: trimmedCmd,
        ...(args.length > 0 ? { args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
      });
      onStatusMessage(`${server.name} added to your active connectors.`);
      await onAdded(server);
      onClose();
    } catch (error) {
      setErrorText(
        errorMessage(error, "Could not add this local MCP connector."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Add custom connector"
      className="conn-drawer conn-custom-drawer"
    >
      <div className="conn-drawer__status-row">
        <div>
          <strong className="conn-mail-section-title">
            Add custom connector (MCP)
          </strong>
          <p className="conn-drawer__hint">
            Paste any remote MCP URL (like <code>https://mcp.coros.com</code>)
            or configure a local stdio MCP command.
          </p>
        </div>
        <button
          className="text-button"
          disabled={busy}
          onClick={onClose}
          type="button"
        >
          Close
        </button>
      </div>

      {errorText && (
        <div className="conn-alert conn-alert--danger" role="alert">
          {errorText}
        </div>
      )}

      <div
        aria-label="Connector transport"
        className="mcp-transport-group"
        role="radiogroup"
      >
        <button
          aria-checked={transport === "http"}
          className="mcp-transport-option"
          onClick={() => {
            setTransport("http");
            setErrorText(null);
          }}
          role="radio"
          type="button"
        >
          <strong>Remote MCP URL</strong>
          <span>HTTPS endpoint (Coros, FieldRadar, Pocket, custom APIs)</span>
        </button>
        <button
          aria-checked={transport === "stdio"}
          className="mcp-transport-option"
          onClick={() => {
            setTransport("stdio");
            setErrorText(null);
          }}
          role="radio"
          type="button"
        >
          <strong>Local MCP command</strong>
          <span>Run an npx, uvx, node, or python MCP server locally</span>
        </button>
      </div>

      <form
        className="conn-drawer__form"
        onSubmit={(event) => void handleSubmit(event)}
      >
        <label className="conn-drawer__field">
          <span>Connector name</span>
          <input
            disabled={busy}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Coros, FieldRadar, Pocket"
            required
            value={name}
          />
        </label>

        {transport === "http" ? (
          <>
            <label className="conn-drawer__field">
              <span>Remote MCP server URL</span>
              <input
                disabled={busy}
                onChange={(event) => setUrl(event.target.value)}
                placeholder="https://mcp.coros.com"
                required
                spellCheck={false}
                type="url"
                value={url}
              />
            </label>
            <div className="conn-drawer__field">
              <span>Authentication</span>
              <div
                aria-label="Remote MCP authentication"
                className="mcp-transport-group"
                role="radiogroup"
              >
                <button
                  aria-checked={httpAuthMode === "oauth"}
                  className="mcp-transport-option"
                  disabled={busy}
                  onClick={() => {
                    setHttpAuthMode("oauth");
                    setErrorText(null);
                  }}
                  role="radio"
                  type="button"
                >
                  <strong>Sign in in browser (OAuth)</strong>
                  <span>Opens your browser to sign in with OAuth</span>
                </button>
                <button
                  aria-checked={httpAuthMode === "token"}
                  className="mcp-transport-option"
                  disabled={busy}
                  onClick={() => {
                    setHttpAuthMode("token");
                    setErrorText(null);
                  }}
                  role="radio"
                  type="button"
                >
                  <strong>API key / Bearer token (or none)</strong>
                  <span>Paste a token or connect without authentication</span>
                </button>
              </div>
            </div>
            {httpAuthMode === "oauth" ? (
              <details className="conn-oauth-details">
                <summary>OAuth Client ID (optional)</summary>
                <label className="conn-drawer__field">
                  <span>OAuth Client ID (optional)</span>
                  <input
                    autoComplete="off"
                    disabled={busy}
                    onChange={(event) => setClientId(event.target.value)}
                    placeholder="Leave blank for automatic registration"
                    spellCheck={false}
                    value={clientId}
                  />
                </label>
              </details>
            ) : (
              <label className="companion-checkbox">
                <input
                  checked={needsToken}
                  disabled={busy}
                  onChange={(event) => setNeedsToken(event.target.checked)}
                  type="checkbox"
                />
                <span>
                  Needs a Bearer token or API key (entered in Teyrin&apos;s
                  secure key window, stored encrypted)
                </span>
              </label>
            )}
          </>
        ) : (
          <>
            <div className="conn-drawer__row">
              <label className="conn-drawer__field">
                <span>Command</span>
                <input
                  disabled={busy}
                  onChange={(event) => setCommand(event.target.value)}
                  placeholder="npx"
                  required
                  spellCheck={false}
                  value={command}
                />
              </label>
              <label className="conn-drawer__field">
                <span>Arguments (space-separated)</span>
                <input
                  disabled={busy}
                  onChange={(event) => setArgsDraft(event.target.value)}
                  placeholder="-y @modelcontextprotocol/server-..."
                  spellCheck={false}
                  value={argsDraft}
                />
              </label>
            </div>
            <label className="conn-drawer__field">
              <span>
                Environment variables (optional, one KEY=VALUE per line)
              </span>
              <textarea
                disabled={busy}
                onChange={(event) => setEnvDraft(event.target.value)}
                placeholder="API_KEY=..."
                rows={2}
                spellCheck={false}
                value={envDraft}
              />
            </label>
          </>
        )}

        <div className="conn-drawer__actions">
          <button
            className="primary-button"
            disabled={
              busy ||
              !name.trim() ||
              (transport === "http" ? !url.trim() : !command.trim())
            }
            type="submit"
          >
            {transport === "http" && httpAuthMode === "oauth"
              ? busy
                ? "Opening browser…"
                : "Sign in & connect"
              : busy
                ? "Adding connector…"
                : "Add connector"}
          </button>
          <button
            className="text-button"
            disabled={busy}
            onClick={onClose}
            type="button"
          >
            Cancel
          </button>
        </div>
      </form>
    </section>
  );
}
