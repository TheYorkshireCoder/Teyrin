import { useEffect, useState, type FormEvent } from "react";

import { errorMessage } from "../../types/app";

const ACTIONS = {
  "browser.type": "Type confidential text on a website",
  "code.network_run": "Run a command that uses the internet",
  "code.network_process": "Keep a command running that uses the internet",
  "gmail.create_draft": "Save a Gmail draft",
  "outlook.create_draft": "Save an Outlook draft",
} as const;

type Action = keyof typeof ACTIONS;
type Permission = {
  readonly id: string;
  readonly resource: string;
  readonly toolName: string;
};

function label(tool: string): string {
  return Object.hasOwn(ACTIONS, tool) ? ACTIONS[tool as Action] : tool;
}

export function StandingPermissionsSettingsCard() {
  const api = window.teyrin?.approvals?.standing;
  const [rules, setRules] = useState<readonly Permission[]>([]);
  const [workspaces, setWorkspaces] = useState<
    readonly { readonly id: string; readonly name: string }[]
  >([]);
  const [action, setAction] = useState<Action>("browser.type");
  const [resource, setResource] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  // Opens itself when there is something to see, and stays as the owner left it.
  const [open, setOpen] = useState(false);
  const workspaceAction = action.startsWith("code.");

  useEffect(() => {
    if (!api) return;
    let active = true;
    void api({ action: "list" })
      .then((items) => {
        if (!active) return;
        setRules(items);
        if (items.length > 0) setOpen(true);
      })
      .catch((error: unknown) => {
        if (active)
          setStatus(errorMessage(error, "These could not be loaded."));
      });
    void window.teyrin?.code
      ?.state()
      .then((state) => {
        if (active) setWorkspaces(state.workspaces);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api]);

  async function update(
    input:
      | {
          readonly action: "add";
          readonly toolName: string;
          readonly resource: string;
        }
      | { readonly action: "revoke"; readonly id: string },
  ) {
    if (!api || busy) return;
    setBusy(true);
    setStatus("");
    try {
      setRules(await api(input));
      if (input.action === "add") setResource("");
      setStatus(input.action === "add" ? "Saved." : "Teyrin will ask again.");
    } catch (error) {
      setStatus(errorMessage(error, "That could not be changed."));
    } finally {
      setBusy(false);
    }
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void update({ action: "add", toolName: action, resource });
  }

  if (!api) return null;
  return (
    <details
      className="more-options"
      onToggle={(event) => setOpen(event.currentTarget.open)}
      open={open}
    >
      <summary>Always allow one action in one place</summary>
      <form className="form" onSubmit={add}>
        <div className="form__row">
          <label className="field">
            <span>Action</span>
            <select
              value={action}
              onChange={(event) => {
                setAction(event.target.value as Action);
                setResource("");
              }}
              disabled={busy}
            >
              {Object.entries(ACTIONS).map(([value, title]) => (
                <option key={value} value={value}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          {workspaceAction ? (
            <label className="field">
              <span>Folder</span>
              <select
                value={resource}
                onChange={(event) => setResource(event.target.value)}
                disabled={busy}
              >
                <option value="">Choose a folder</option>
                {workspaces.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <label className="field">
              <span>
                {action === "browser.type" ? "Website" : "Email address"}
              </span>
              <input
                type={action === "browser.type" ? "url" : "email"}
                placeholder={
                  action === "browser.type"
                    ? "https://example.com"
                    : "you@example.com"
                }
                value={resource}
                onChange={(event) => setResource(event.target.value)}
                disabled={busy}
                required
              />
            </label>
          )}
          <button
            className="secondary-button form__row-button"
            type="submit"
            disabled={busy || !resource.trim()}
          >
            Allow
          </button>
        </div>
      </form>
      {rules.length > 0 && (
        <ul aria-label="Allowed in one place" className="setting-items">
          {rules.map((rule) => (
            <li key={rule.id}>
              <span>
                {label(rule.toolName)}{" "}
                <small>
                  {workspaces.find(
                    (workspace) => workspace.id === rule.resource,
                  )?.name ?? rule.resource}
                </small>
              </span>
              <button
                className="text-button"
                type="button"
                disabled={busy}
                aria-label={`Ask again for ${label(rule.toolName)}, ${rule.resource}`}
                onClick={() => void update({ action: "revoke", id: rule.id })}
              >
                Ask again
              </button>
            </li>
          ))}
        </ul>
      )}
      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}
    </details>
  );
}
