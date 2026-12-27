import { useEffect, useState, type FormEvent } from "react";

/*
 * Settings for MCP servers and for tools the owner lets run without asking.
 * Secret values (environment variables, access tokens) are typed in Teyrin's
 * secure key window, never here; the list shows only their names.
 */

function messageOf(error: unknown, fallback: string): string {
  if (!(error instanceof Error) || !error.message) return fallback;
  return (
    error.message
      .replace(/^Error invoking remote method '[^']*':\s*/u, "")
      .replace(/^[A-Za-z]*Error:\s*/u, "")
      .trim() || fallback
  );
}

/**
 * Environment variable names, one per line or comma-separated. Values are
 * asked for in the secure key window, so a "NAME=value" line is refused.
 */
export function parseEnvNames(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split(/[\r\n,]+/u)) {
    const name = raw.trim();
    if (!name) continue;
    if (name.includes("=")) {
      throw new Error(
        "Enter only the names. Teyrin asks for each value in its secure key window.",
      );
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)) {
      throw new Error(`"${name.slice(0, 40)}" isn't a valid variable name.`);
    }
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

type McpServerOAuthView = Omit<McpServerView, "status"> & {
  readonly authMode?: "header" | "none" | "oauth";
  readonly needsReauth?: boolean;
  readonly oauthStatus?: string;
  readonly status: McpServerView["status"] | "needs_reauth";
  readonly url?: string;
};

function getHttpsUrl(server: McpServerOAuthView): string | null {
  if (server.transport !== "http") return null;
  const candidate = (server.url ?? server.target ?? "").trim();
  return /^https:\/\//iu.test(candidate) ? candidate : null;
}

function oauthSignInLabel(server: McpServerOAuthView): string {
  if (server.authMode === "oauth") {
    const needsReauth =
      Boolean(server.needsReauth) ||
      server.status === "needs_reauth" ||
      server.oauthStatus === "needs_reauth";
    return needsReauth ? "Reconnect" : "Re-authenticate";
  }
  return "Sign in (OAuth)";
}

const STATUS_LABEL: Record<string, string> = {
  error: "Not reachable",
  needs_reauth: "Reconnect needed",
  off: "Off",
  ready: "Ready",
  waiting: "Starts when needed",
};

export function McpServersSettings() {
  const [servers, setServers] = useState<readonly McpServerOAuthView[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState({
    args: "",
    command: "",
    cwd: "",
    envNames: "",
    headerName: "",
    httpAuthMode: "oauth" as "header" | "oauth",
    name: "",
    needsToken: true,
    oauthClientId: "",
    transport: "stdio" as "http" | "stdio",
    url: "",
  });

  useEffect(() => {
    void window.teyrin?.mcp
      ?.list()
      .then((list) => setServers(list as readonly McpServerOAuthView[]))
      .catch(() => setStatus("MCP servers are unavailable."));
  }, []);

  async function run(
    action: () => Promise<unknown>,
    done: string,
  ): Promise<boolean> {
    const mcp = window.teyrin?.mcp;
    if (!mcp) return false;
    setBusy(true);
    try {
      const outcome = await action();
      if (
        outcome &&
        typeof outcome === "object" &&
        "connected" in outcome &&
        !outcome.connected
      ) {
        throw new Error(
          "Sign-in finished, but the tools are not ready. Test the connection again.",
        );
      }
      setServers((await mcp.list()) as readonly McpServerOAuthView[]);
      setStatus(done);
      return true;
    } catch (error) {
      setStatus(messageOf(error, "That did not work."));
      setServers(
        (await mcp
          .list()
          .catch(() => servers)) as readonly McpServerOAuthView[],
      );
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function signInServerOAuth(
    server: McpServerOAuthView,
    httpsUrl: string,
  ) {
    const connectOAuth = window.teyrin?.mcp?.connectOAuth;
    if (!connectOAuth) {
      setStatus("Browser sign-in (OAuth) is unavailable in this build.");
      return;
    }
    await run(
      () => connectOAuth({ name: server.name, url: httpsUrl }),
      `Connected ${server.name} via browser sign-in.`,
    );
  }

  function resetDraftFields() {
    setDraft((current) => ({
      ...current,
      args: "",
      command: "",
      cwd: "",
      envNames: "",
      headerName: "",
      name: "",
      oauthClientId: "",
      url: "",
    }));
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const mcp = window.teyrin?.mcp;
    if (!mcp) return;
    if (draft.transport === "http" && draft.httpAuthMode === "oauth") {
      const trimmedName = draft.name.trim();
      const trimmedUrl = draft.url.trim();
      const trimmedClientId = draft.oauthClientId.trim();
      if (!/^https:\/\//iu.test(trimmedUrl)) {
        setStatus("Browser sign-in (OAuth) requires an https:// server URL.");
        return;
      }
      if (!mcp.connectOAuth) {
        setStatus("Browser sign-in (OAuth) is unavailable in this build.");
        return;
      }
      const ok = await run(
        () =>
          mcp.connectOAuth!({
            ...(trimmedClientId ? { clientId: trimmedClientId } : {}),
            name: trimmedName,
            url: trimmedUrl,
          }),
        `Connected ${trimmedName} via browser sign-in.`,
      );
      if (ok) resetDraftFields();
      return;
    }
    let envNames: string[];
    try {
      envNames =
        draft.transport === "stdio" ? parseEnvNames(draft.envNames) : [];
    } catch (error) {
      setStatus(messageOf(error, "Check the variable names."));
      return;
    }
    const args = draft.args
      .split(/\r?\n/u)
      .map((arg) => arg.trim())
      .filter(Boolean);
    const ok = await run(() => {
      if (draft.transport === "stdio") {
        const local = {
          args,
          command: draft.command.trim(),
          ...(draft.cwd.trim() ? { cwd: draft.cwd.trim() } : {}),
          name: draft.name.trim(),
        };
        if (envNames.length === 0) {
          return mcp.add({ ...local, transport: "stdio" });
        }
        if (!mcp.addLocalWithSecrets) {
          throw new Error("Secure value entry is unavailable in this build.");
        }
        return mcp.addLocalWithSecrets({ ...local, envNames });
      }
      if (draft.needsToken) {
        if (!mcp.addWithToken) {
          throw new Error("Secure token entry is unavailable in this build.");
        }
        return mcp.addWithToken({
          headerName: draft.headerName.trim() || "Authorization",
          name: draft.name.trim(),
          url: draft.url.trim(),
        });
      }
      return mcp.add({
        name: draft.name.trim(),
        transport: "http",
        url: draft.url.trim(),
      });
    }, "Server added.");
    if (ok) resetDraftFields();
  }

  return (
    <section className="state-card mcp-settings" aria-labelledby="mcp-heading">
      <h2 id="mcp-heading">MCP servers</h2>
      <p className="route-copy">
        Add a Model Context Protocol server and its tools become available in
        chat. Teyrin asks before each tool runs, unless you choose to always
        allow it.
      </p>
      {servers.length > 0 && (
        <ul className="mcp-server-list">
          {servers.map((server) => {
            const httpsUrl = getHttpsUrl(server);
            const statusTone =
              server.status === "needs_reauth" ? "error" : server.status;
            return (
              <li key={server.id}>
                <div>
                  <strong>{server.name}</strong>{" "}
                  <span className={`mcp-status mcp-status-${statusTone}`}>
                    {STATUS_LABEL[server.status] ?? "Not reachable"}
                  </span>
                  <small>{server.target}</small>
                  {server.envNames.length + server.headerNames.length > 0 && (
                    <small>
                      Secrets:{" "}
                      {[...server.envNames, ...server.headerNames].join(", ")}
                    </small>
                  )}
                  {server.error && (
                    <pre className="mcp-stderr" role="alert">
                      {server.error}
                    </pre>
                  )}
                  {server.tools.length > 0 && (
                    <details>
                      <summary>
                        {server.tools.length} tool
                        {server.tools.length === 1 ? "" : "s"}
                      </summary>
                      <small>{server.tools.join(", ")}</small>
                    </details>
                  )}
                </div>
                <div className="mcp-server-actions">
                  {httpsUrl && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void signInServerOAuth(server, httpsUrl)}
                      type="button"
                    >
                      {oauthSignInLabel(server)}
                    </button>
                  )}
                  <button
                    className="secondary-button"
                    disabled={busy || !server.enabled}
                    onClick={() =>
                      void run(
                        () => window.teyrin!.mcp.test(server.id),
                        "Checked.",
                      )
                    }
                    type="button"
                  >
                    Test
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          window.teyrin!.mcp.setEnabled(
                            server.id,
                            !server.enabled,
                          ),
                        server.enabled ? "Turned off." : "Turned on.",
                      )
                    }
                    type="button"
                  >
                    {server.enabled ? "Turn off" : "Turn on"}
                  </button>
                  <button
                    className="text-button danger-button"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () => window.teyrin!.mcp.remove(server.id),
                        "Removed.",
                      )
                    }
                    type="button"
                  >
                    Remove
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <form className="limits-form mcp-form-card" onSubmit={add}>
        <label>
          Name
          <input
            maxLength={40}
            onChange={(event) =>
              setDraft({ ...draft, name: event.target.value })
            }
            placeholder="e.g. Local Filesystem"
            required
            value={draft.name}
          />
        </label>
        <div>
          <p className="mcp-form-section-label">Server type</p>
          <div
            aria-label="Kind"
            className="mcp-transport-group"
            role="radiogroup"
          >
            <button
              aria-checked={draft.transport === "stdio"}
              className="mcp-transport-option"
              onClick={() => setDraft({ ...draft, transport: "stdio" })}
              role="radio"
              type="button"
            >
              <strong>Runs on this computer (stdio)</strong>
              <span>Launches a local command such as npx or python</span>
            </button>
            <button
              aria-checked={draft.transport === "http"}
              className="mcp-transport-option"
              onClick={() => setDraft({ ...draft, transport: "http" })}
              role="radio"
              type="button"
            >
              <strong>Remote (HTTP)</strong>
              <span>Connects to a hosted MCP endpoint over HTTPS</span>
            </button>
          </div>
        </div>
        {draft.transport === "stdio" ? (
          <>
            <label>
              Command
              <input
                onChange={(event) =>
                  setDraft({ ...draft, command: event.target.value })
                }
                placeholder="npx"
                required
                value={draft.command}
              />
            </label>
            <label>
              Arguments, one per line
              <textarea
                onChange={(event) =>
                  setDraft({ ...draft, args: event.target.value })
                }
                placeholder={
                  "-y\n@modelcontextprotocol/server-filesystem\nC:\\Users\\me\\Documents"
                }
                rows={3}
                value={draft.args}
              />
            </label>
            <label>
              Working folder (optional)
              <input
                onChange={(event) =>
                  setDraft({ ...draft, cwd: event.target.value })
                }
                value={draft.cwd}
              />
            </label>
            <label>
              Environment variable names, one per line (optional)
              <textarea
                autoComplete="off"
                onChange={(event) =>
                  setDraft({ ...draft, envNames: event.target.value })
                }
                placeholder="GITHUB_TOKEN"
                rows={2}
                spellCheck={false}
                value={draft.envNames}
              />
              <span className="route-copy">
                Teyrin asks for each value in its secure key window.
              </span>
            </label>
          </>
        ) : (
          <>
            <label>
              URL
              <input
                onChange={(event) =>
                  setDraft({ ...draft, url: event.target.value })
                }
                placeholder="https://example.com/mcp"
                required
                type="url"
                value={draft.url}
              />
            </label>
            <div>
              <p className="mcp-form-section-label">Authentication</p>
              <div
                aria-label="Remote HTTP authentication"
                className="mcp-transport-group"
                role="radiogroup"
              >
                <button
                  aria-checked={draft.httpAuthMode === "oauth"}
                  className="mcp-transport-option"
                  onClick={() => setDraft({ ...draft, httpAuthMode: "oauth" })}
                  role="radio"
                  type="button"
                >
                  <strong>Browser sign-in (OAuth)</strong>
                  <span>
                    Opens your browser to sign in with the server&apos;s OAuth
                    flow
                  </span>
                </button>
                <button
                  aria-checked={draft.httpAuthMode === "header"}
                  className="mcp-transport-option"
                  onClick={() => setDraft({ ...draft, httpAuthMode: "header" })}
                  role="radio"
                  type="button"
                >
                  <strong>Access token / no auth</strong>
                  <span>Send an API key or token, or connect without auth</span>
                </button>
              </div>
            </div>
            {draft.httpAuthMode === "oauth" ? (
              <details className="conn-oauth-details">
                <summary>OAuth Client ID (optional)</summary>
                <label className="conn-drawer__field">
                  <span>OAuth Client ID (optional)</span>
                  <input
                    autoComplete="off"
                    onChange={(event) =>
                      setDraft({ ...draft, oauthClientId: event.target.value })
                    }
                    placeholder="Leave blank for automatic registration"
                    spellCheck={false}
                    value={draft.oauthClientId}
                  />
                </label>
              </details>
            ) : (
              <>
                <label className="companion-checkbox">
                  <input
                    checked={draft.needsToken}
                    onChange={(event) =>
                      setDraft({ ...draft, needsToken: event.target.checked })
                    }
                    type="checkbox"
                  />
                  Needs a Bearer token or API key (entered in Teyrin&apos;s
                  secure key window)
                </label>
                {draft.needsToken ? (
                  <label>
                    Header name (optional)
                    <input
                      autoComplete="off"
                      onChange={(event) =>
                        setDraft({ ...draft, headerName: event.target.value })
                      }
                      placeholder="Authorization"
                      spellCheck={false}
                      value={draft.headerName}
                    />
                  </label>
                ) : null}
              </>
            )}
          </>
        )}
        <div className="mcp-form-actions">
          <button className="primary-button" disabled={busy} type="submit">
            {draft.transport === "http" && draft.httpAuthMode === "oauth"
              ? busy
                ? "Signing in…"
                : "Sign in & add server"
              : "Add server"}
          </button>
        </div>
      </form>
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </section>
  );
}
