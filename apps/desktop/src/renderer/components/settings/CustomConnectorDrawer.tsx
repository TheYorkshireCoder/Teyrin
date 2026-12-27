import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

import { parseEnvNames } from "../../mcp-settings";
import { errorMessage } from "../../types/app";

export interface CustomConnectorDrawerProps {
  readonly preset?: {
    readonly name: string;
    readonly url: string;
    readonly verifiedByTeyrin: boolean;
  } | null;
  readonly onAdded: (server: McpServerView) => Promise<void> | void;
  readonly onClose: () => void;
  readonly onStatusMessage: (message: string | null) => void;
}

export function CustomConnectorDrawer({
  preset,
  onAdded,
  onClose,
  onStatusMessage,
}: CustomConnectorDrawerProps) {
  const [transport, setTransport] = useState<"http" | "stdio">("http");
  const [httpAuthMode, setHttpAuthMode] = useState<"oauth" | "token">("oauth");
  const [name, setName] = useState(preset?.name ?? "");
  const [url, setUrl] = useState(preset?.url ?? "");
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameInput.current?.focus({ preventScroll: true });
    nameInput.current?.closest("section")?.scrollIntoView({ block: "nearest" });
  }, [preset]);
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
      setErrorText(
        "Enter a connector name (e.g. Company wiki, Internal tracker).",
      );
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
          const server = (await mcp.list()).find(
            (item) => item.id === result.serverId,
          );
          if (!result.connected || server?.status !== "ready") {
            if (server) await onAdded(server);
            setErrorText(
              "Sign-in finished, but the tools are not ready. Check the connection and try again.",
            );
            return;
          }
          onStatusMessage(server.name + " connected via browser sign-in.");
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
      const args = argsDraft
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(Boolean);
      const envNames = parseEnvNames(envDraft);
      const local = { name: trimmedName, command: trimmedCmd, args };
      if (envNames.length && !mcp.addLocalWithSecrets) {
        throw new Error("Secure value entry is unavailable in this build.");
      }
      const server = envNames.length
        ? await mcp.addLocalWithSecrets!({ ...local, envNames })
        : await mcp.add({ ...local, transport: "stdio" });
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
      data-testid={preset ? "registry-prefill-drawer" : undefined}
      aria-label="Add custom connector"
      className="conn-drawer conn-custom-drawer"
    >
      <div className="conn-drawer__status-row">
        <div>
          <strong className="conn-mail-section-title">
            Add custom connector (MCP)
          </strong>
          <p className="conn-drawer__hint">
            {preset
              ? "Check the publisher and address before signing in. "
              : "Use the HTTPS address from your provider or run a local MCP server."}
            {preset &&
              (preset.verifiedByTeyrin &&
              preset.url === url &&
              name === preset.name
                ? "Known endpoint"
                : "Unverified community server")}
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
          <span>
            HTTPS endpoint (Company wiki, Internal tracker, custom APIs)
          </span>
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
            ref={nameInput}
            maxLength={40}
            placeholder="e.g. Research tools"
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
                  <strong>Browser sign-in (OAuth)</strong>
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
                <span>Arguments (one per line)</span>
                <textarea
                  disabled={busy}
                  onChange={(event) => setArgsDraft(event.target.value)}
                  placeholder="One argument per line"
                  spellCheck={false}
                  value={argsDraft}
                />
              </label>
            </div>
            <label className="conn-drawer__field">
              <span>
                Environment variable names, one per line. Enter values only in
                the secure window.
              </span>
              <textarea
                disabled={busy}
                onChange={(event) => setEnvDraft(event.target.value)}
                placeholder="API_KEY"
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
