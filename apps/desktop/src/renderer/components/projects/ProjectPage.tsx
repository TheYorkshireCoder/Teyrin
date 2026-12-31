import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { Icon } from "../../components";
import {
  errorMessage,
  fileReadDescription,
  formatBytes,
  relativeTime,
  type ConversationSummary,
} from "../../types/app";
import { Menu, type MenuItem } from "../Menu";
import { WorkStudioPanel } from "../WorkStudioPanel";
import { ProjectDecisions } from "./ProjectDecisions";
import { ProjectFolders } from "./ProjectFolders";
import {
  count,
  getProjectSettingsBridge,
  ProjectTile,
  shortPath,
  type ProjectSettingsPanelView,
  type ProjectSummary,
} from "./project-helpers";

const CHATS_SHOWN = 8;
const MADE_SHOWN = 6;
type SkillMode = "ask" | "auto" | "off";

function loadSkillMode(projectId: string): SkillMode {
  try {
    const raw = window.localStorage.getItem(
      `teyrin.project.skillMode.${projectId}`,
    );
    if (raw === "ask" || raw === "off") return raw;
  } catch {
    // Storage can be unavailable; the default then applies.
  }
  return "auto";
}

export interface ProjectPageProps {
  /** What can be done to the project, beside renaming it. */
  readonly actions: readonly MenuItem[];
  readonly artifacts: readonly DesktopArtifactView[];
  /** A card for each project inside this one. */
  readonly children: readonly ReactNode[];
  readonly conversations: readonly ConversationSummary[];
  readonly customTitles: Readonly<Record<string, string>>;
  readonly decisions: readonly ProjectDecisionRecordView[];
  readonly files: readonly WorkspaceFileSummaryView[];
  /** Something that went wrong with the project itself. */
  readonly notice?: string | null;
  readonly onBack: () => void;
  readonly onDecisionsChanged: () => Promise<void> | void;
  readonly onFilesChanged: () => Promise<void> | void;
  readonly onManageSkills?: () => void;
  readonly onNewChat: () => void;
  readonly onOpenArtifact?: (artifact: DesktopArtifactView) => void;
  readonly onOpenConversation: (conversationId: string) => void;
  readonly onOpenFolder: (workspaceId: string) => void;
  readonly onNewInside: () => void;
  readonly onRename: (name: string) => Promise<boolean>;
  readonly onShare: () => void;
  readonly parent?: ProjectSummary | undefined;
  readonly project: ProjectSummary;
  /** Whether other people can open it, in a word or two. */
  readonly sharing?: string | undefined;
  readonly showAllChats?: number;
}

/** One project: its chats, and what Teyrin should know and may use there. */
export function ProjectPage(props: ProjectPageProps) {
  const { project } = props;
  const [status, setStatus] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showAllChats, setShowAllChats] = useState(false);
  const [showAllMade, setShowAllMade] = useState(false);
  useEffect(() => {
    if (props.showAllChats) setShowAllChats(true);
  }, [props.showAllChats]);
  const [studioOpen, setStudioOpen] = useState(false);
  const [addingDecision, setAddingDecision] = useState(false);
  const [settings, setSettings] = useState<ProjectSettingsPanelView | null>(
    null,
  );
  const [instructions, setInstructions] = useState("");
  const [modelId, setModelId] = useState("");
  const [mailId, setMailId] = useState("");
  const [skillMode, setSkillMode] = useState<SkillMode>(() =>
    loadSkillMode(project.id),
  );
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<
    readonly { readonly label: string; readonly value: string }[]
  >([]);
  const [mailAccounts, setMailAccounts] = useState<
    readonly { readonly id: string; readonly label: string }[]
  >([]);
  // What the owner has typed is never replaced by a slower load.
  const touched = useRef(false);
  const settingsApi = getProjectSettingsBridge();

  useEffect(() => {
    let cancelled = false;
    void settingsApi
      ?.get(project.id)
      .then((loaded) => {
        if (cancelled) return;
        setSettings(loaded);
        setModelId(loaded.preferredModelId ?? "");
        setMailId(loaded.linkedMailAccountId ?? "");
        if (!touched.current) setInstructions(loaded.instructions);
      })
      .catch((error) => {
        if (!cancelled)
          setStatus(
            errorMessage(error, "This project's settings could not be loaded."),
          );
      });
    void window.teyrin?.routes
      ?.get?.()
      .then((routes) => {
        if (cancelled) return;
        setModels(
          (routes?.models ?? []).map((item) => ({
            label: `${item.label ?? item.model} (${item.providerId})`,
            value: `${item.providerId}:${item.model}`,
          })),
        );
      })
      .catch(() => undefined);
    void window.teyrin?.personalMail
      ?.list?.()
      .then((accounts) => {
        if (cancelled || !Array.isArray(accounts)) return;
        setMailAccounts(
          accounts.map(({ email, id, label }) => ({
            id,
            label: `${label} (${email})`,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  async function save(patch: {
    readonly instructions?: string;
    readonly linkedMailAccountId?: string | null;
    readonly preferredModelId?: string | null;
  }) {
    if (!settingsApi) return;
    setSaving(true);
    setStatus(null);
    try {
      const next = await settingsApi.save(project.id, patch);
      setSettings(next);
      if (patch.instructions !== undefined) touched.current = false;
    } catch (error) {
      setStatus(errorMessage(error, "That could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  async function submitName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = renaming?.trim();
    if (!next || next === project.name || (await props.onRename(next))) {
      setRenaming(null);
    }
  }

  async function changeFiles(
    action: () => Promise<unknown>,
    failed: string,
  ): Promise<void> {
    setSaving(true);
    setStatus(null);
    try {
      await action();
      const latest = await settingsApi?.get(project.id).catch(() => undefined);
      if (latest) setSettings(latest);
      await props.onFilesChanged();
    } catch (error) {
      setStatus(errorMessage(error, failed));
    } finally {
      setSaving(false);
    }
  }

  const importedFiles = props.files.filter(
    (file) =>
      file.status === "ready" && file.destination === "workspace_knowledge",
  );
  const linkedFiles = settings?.linkedFiles ?? [];
  const chats = showAllChats
    ? props.conversations
    : props.conversations.slice(0, CHATS_SHOWN);
  const instructionsChanged =
    settings !== null && instructions !== settings.instructions;

  if (studioOpen) {
    return (
      <div className="page-scroll">
        <section aria-label="Work Studio" className="page-container">
          <button
            className="back-link"
            onClick={() => setStudioOpen(false)}
            type="button"
          >
            <Icon name="chevron" />
            <span>{project.name}</span>
          </button>
          <WorkStudioPanel
            artifacts={props.artifacts}
            files={props.files.filter((file) => file.projectId === project.id)}
            {...(props.onOpenArtifact
              ? { onOpenArtifact: props.onOpenArtifact }
              : {})}
            projectId={project.id}
            projectName={project.name}
          />
        </section>
      </div>
    );
  }

  return (
    <div className="page-scroll">
      <section
        aria-labelledby="project-heading"
        className="page-container project-page"
        data-testid="project-page"
      >
        <button className="back-link" onClick={props.onBack} type="button">
          <Icon name="chevron" />
          <span>{props.parent?.name ?? "Projects"}</span>
        </button>

        <header className="page-header project-page__header">
          <ProjectTile large project={project} />
          <div className="page-header__text">
            {renaming === null ? (
              <h1 id="project-heading">{project.name}</h1>
            ) : (
              <form onSubmit={(event) => void submitName(event)}>
                <input
                  aria-label={`Rename ${project.name}`}
                  autoFocus
                  className="title-input"
                  maxLength={80}
                  onBlur={() => setRenaming(null)}
                  onChange={(event) => setRenaming(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setRenaming(null);
                  }}
                  value={renaming}
                />
              </form>
            )}
          </div>
          <div className="page-header__actions">
            <Menu
              items={[
                {
                  icon: "edit",
                  label: "Rename",
                  onSelect: () => setRenaming(project.name),
                },
                {
                  icon: "book",
                  label: "Record a decision",
                  onSelect: () => setAddingDecision(true),
                },
                ...props.actions,
              ]}
              label={`More actions for ${project.name}`}
            />
            {props.sharing && (
              <button
                className="secondary-button"
                onClick={props.onShare}
                type="button"
              >
                <Icon name="share" />
                <span>{props.sharing}</span>
              </button>
            )}
            <button
              className="primary-button"
              onClick={props.onNewChat}
              type="button"
            >
              <Icon name="plus" />
              <span>New chat</span>
            </button>
          </div>
        </header>

        {(status ?? props.notice) && (
          <p className="status-banner" role="status">
            {status ?? props.notice}
          </p>
        )}

        <div className="project-page__columns">
          <div className="project-page__main">
            {props.children.length > 0 && (
              <section aria-labelledby="inner-projects" className="block">
                <header className="block__head">
                  <h2 id="inner-projects">Projects</h2>
                  <button
                    className="text-button"
                    onClick={props.onNewInside}
                    type="button"
                  >
                    New project here
                  </button>
                </header>
                <ul
                  aria-label="Projects inside this one"
                  className="project-grid"
                >
                  {props.children}
                </ul>
              </section>
            )}

            <section aria-labelledby="project-chats-heading" className="block">
              <header className="block__head">
                <h2 id="project-chats-heading">Chats</h2>
              </header>
              {chats.length === 0 ? (
                <button
                  className="start-box"
                  onClick={props.onNewChat}
                  type="button"
                >
                  <Icon name="message" />
                  <span>
                    <strong>Start the first chat</strong>
                    <small>
                      Teyrin already knows this project&apos;s instructions,
                      folders and files.
                    </small>
                  </span>
                </button>
              ) : (
                <ul aria-label="Project chats" className="rows">
                  {chats.map((chat) => (
                    <li key={chat.id}>
                      <button
                        className="row row--link"
                        onClick={() => props.onOpenConversation(chat.id)}
                        type="button"
                      >
                        <span className="row__main">
                          <strong>
                            {props.customTitles[chat.id] ?? chat.title}
                          </strong>
                        </span>
                        <small>{relativeTime(chat.updatedAt)}</small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {props.conversations.length > CHATS_SHOWN && (
                <button
                  className="text-button block__more"
                  onClick={() => setShowAllChats((current) => !current)}
                  type="button"
                >
                  {showAllChats
                    ? "Show fewer"
                    : `Show all ${props.conversations.length}`}
                </button>
              )}
            </section>

            {(props.artifacts.length > 0 || props.files.length > 0) && (
              <section
                aria-labelledby="project-documents"
                className="block"
                data-testid="project-documents"
              >
                <header className="block__head">
                  <h2 id="project-documents">Made here</h2>
                  <button
                    className="text-button"
                    data-testid="open-work-studio"
                    onClick={() => setStudioOpen(true)}
                    title="Look through and compare documents and spreadsheets"
                    type="button"
                  >
                    Open Work Studio
                  </button>
                </header>
                {props.artifacts.length > 0 && (
                  <ul className="rows">
                    {(showAllMade
                      ? props.artifacts
                      : props.artifacts.slice(0, MADE_SHOWN)
                    ).map((artifact) => (
                      <li key={artifact.artifactId}>
                        <button
                          className="row row--link"
                          disabled={!props.onOpenArtifact}
                          onClick={() => props.onOpenArtifact?.(artifact)}
                          type="button"
                        >
                          <Icon name="file" />
                          <span className="row__main">
                            <strong>{artifact.title}</strong>
                          </span>
                          <small>{artifact.format.toUpperCase()}</small>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!showAllMade && props.artifacts.length > MADE_SHOWN && (
                  <button
                    className="text-button"
                    onClick={() => setShowAllMade(true)}
                    type="button"
                  >
                    Show all {props.artifacts.length}
                  </button>
                )}
              </section>
            )}

            <ProjectDecisions
              adding={addingDecision}
              decisions={props.decisions}
              onAddingChange={setAddingDecision}
              onChanged={props.onDecisionsChanged}
              onStatus={setStatus}
              projectId={project.id}
            />
          </div>

          <aside aria-label="About this project" className="project-page__side">
            {settingsApi && (
              <section
                aria-labelledby="project-instructions-heading"
                className="side-card"
              >
                <h2 id="project-instructions-heading">Instructions</h2>
                <form
                  className="form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save({ instructions });
                  }}
                >
                  <textarea
                    aria-label="Project instructions"
                    onChange={(event) => {
                      touched.current = true;
                      setInstructions(event.target.value);
                    }}
                    placeholder="What should Teyrin always know or do here?"
                    rows={Math.min(
                      10,
                      Math.max(3, Math.ceil(instructions.length / 38)),
                    )}
                    value={instructions}
                  />
                  {instructionsChanged && (
                    <div className="form__actions">
                      <button
                        className="text-button"
                        onClick={() => {
                          touched.current = false;
                          setInstructions(settings.instructions);
                        }}
                        type="button"
                      >
                        Undo
                      </button>
                      <button
                        className="primary-button"
                        disabled={saving}
                        type="submit"
                      >
                        Save
                      </button>
                    </div>
                  )}
                </form>
              </section>
            )}

            <ProjectFolders
              onOpenFolder={props.onOpenFolder}
              onSettingsChanged={setSettings}
              onStatus={setStatus}
              projectId={project.id}
              settings={settings}
            />

            <section
              aria-labelledby="project-files-heading"
              className="side-card"
            >
              <header className="block__head">
                <h2 id="project-files-heading">Files</h2>
                <Menu
                  disabled={saving}
                  items={[
                    {
                      hint: "Look through documents and spreadsheets side by side",
                      icon: "panel",
                      label: "Open Work Studio",
                      onSelect: () => setStudioOpen(true),
                    },
                    ...(settingsApi
                      ? [
                          {
                            hint: "Teyrin reads the latest version each time",
                            icon: "attach" as const,
                            label: "Link a file instead of copying it",
                            onSelect: () =>
                              void changeFiles(
                                () => settingsApi.pickFile(project.id),
                                "The file could not be linked.",
                              ),
                          },
                        ]
                      : []),
                  ]}
                  label="More ways to add a file"
                />
              </header>
              {importedFiles.length + linkedFiles.length === 0 ? (
                <p className="side-card__empty">
                  Add documents, pictures or spreadsheets for Teyrin to use in
                  every chat here.
                </p>
              ) : (
                <ul aria-label="Project files" className="rows rows--tight">
                  {linkedFiles.map((file) => (
                    <li className="row" key={file.id}>
                      <Icon name="file" />
                      <span className="row__main">
                        <strong>{file.label}</strong>
                        <small title={file.path}>{shortPath(file.path)}</small>
                      </span>
                      <span className="tag">Linked</span>
                      <button
                        aria-label={`Remove ${file.label}`}
                        className="icon-button icon-button--sm row__remove"
                        disabled={saving}
                        onClick={() =>
                          void changeFiles(
                            () =>
                              settingsApi!.removeLink(
                                project.id,
                                "file",
                                file.id,
                              ),
                            "The file could not be removed.",
                          )
                        }
                        title="Remove"
                        type="button"
                      >
                        <Icon name="close" />
                      </button>
                    </li>
                  ))}
                  {importedFiles.map((file) => (
                    <li className="row" key={file.fileId}>
                      <Icon name="file" />
                      <span className="row__main">
                        <strong>{file.displayName}</strong>
                        <small>
                          {fileReadDescription(file)} ·{" "}
                          {formatBytes(file.sizeBytes)}
                        </small>
                      </span>
                      <button
                        aria-label={`Remove ${file.displayName}`}
                        className="icon-button icon-button--sm row__remove"
                        disabled={saving}
                        onClick={() =>
                          void changeFiles(
                            () => window.teyrin!.files!.delete(file.fileId),
                            "The file could not be removed.",
                          )
                        }
                        title="Remove"
                        type="button"
                      >
                        <Icon name="close" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <button
                className="add-button"
                disabled={saving || !window.teyrin?.files}
                onClick={() =>
                  void changeFiles(
                    () =>
                      window.teyrin!.files!.import({
                        destination: "workspace_knowledge",
                      }),
                    "The file could not be added.",
                  )
                }
                type="button"
              >
                <Icon name="plus" />
                <span>Add file</span>
              </button>
            </section>

            <details
              className="more-options"
              data-testid="project-more-options"
            >
              <summary>More options</summary>
              {settingsApi && (
                <>
                  <label className="field">
                    <span>AI model for new chats</span>
                    <select
                      aria-label="Project default model"
                      onChange={(event) => {
                        setModelId(event.target.value);
                        void save({
                          preferredModelId: event.target.value || null,
                        });
                      }}
                      value={modelId}
                    >
                      <option value="">Same as everywhere else</option>
                      {modelId &&
                        !models.some(({ value }) => value === modelId) && (
                          <option value={modelId}>{modelId}</option>
                        )}
                      {models.map(({ label, value }) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="field">
                    <span>Email account</span>
                    <select
                      aria-label="Project linked email account"
                      onChange={(event) => {
                        setMailId(event.target.value);
                        void save({
                          linkedMailAccountId: event.target.value || null,
                        });
                      }}
                      value={mailId}
                    >
                      <option value="">Any connected account</option>
                      {mailId &&
                        !mailAccounts.some(({ id }) => id === mailId) && (
                          <option value={mailId}>Saved email account</option>
                        )}
                      {mailAccounts.map(({ id, label }) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <label className="field">
                <span>Skills</span>
                <select
                  aria-label="Skill usage in this project"
                  data-testid="project-skill-mode"
                  onChange={(event) => {
                    const next = event.target.value as SkillMode;
                    setSkillMode(next);
                    try {
                      window.localStorage.setItem(
                        `teyrin.project.skillMode.${project.id}`,
                        next,
                      );
                    } catch {
                      // Storage can be unavailable; it then lasts this visit.
                    }
                  }}
                  value={skillMode}
                >
                  <option value="auto">Use them when they fit</option>
                  <option value="ask">Ask me first</option>
                  <option value="off">Do not use them here</option>
                </select>
              </label>
              {props.onManageSkills && (
                <button
                  className="text-button"
                  data-testid="project-manage-skills-btn"
                  onClick={props.onManageSkills}
                  type="button"
                >
                  Manage skills
                </button>
              )}
            </details>
          </aside>
        </div>
        <span className="sr-only">
          {count(props.conversations.length, "chat")}
        </span>
      </section>
    </div>
  );
}
