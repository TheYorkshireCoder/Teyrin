import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";

import "../styles/workspace-views-polish.css";

import { Icon } from "../components";

export type SkillStudioMode = "ask" | "build" | "plan";

export type SkillStudioSource = "built_in" | "custom" | "workspace";

export type SkillStudioTrust =
  "built_in" | "owner_configured" | "untrusted_repo_data";

export interface SkillStudioInputField {
  readonly defaultValue?: string;
  readonly key: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly required?: boolean;
}

export interface SkillStudioItemView {
  readonly body: string;
  readonly canModifyPermissions: false;
  readonly category: string;
  readonly customized?: boolean;
  readonly description: string;
  readonly inputs: readonly SkillStudioInputField[];
  readonly mode?: SkillStudioMode;
  readonly name: string;
  readonly readOnly: boolean;
  readonly relativePath?: string;
  readonly slashCommand: string;
  readonly source: SkillStudioSource;
  readonly title: string;
  readonly trust: SkillStudioTrust;
}

export interface SkillStudioSaveInput {
  readonly body: string;
  readonly category: string;
  readonly description: string;
  readonly inputs?: readonly SkillStudioInputField[];
  readonly mode?: SkillStudioMode;
  readonly name: string;
  readonly slashCommand?: string;
  readonly title: string;
}

export interface SkillStudioRunPayload {
  readonly mode?: SkillStudioMode;
  readonly prompt: string;
  readonly skill: SkillStudioItemView;
}

export interface SkillsStudioViewProps {
  readonly loading?: boolean;
  readonly onDeleteSkill: (slug: string) => Promise<void> | void;
  readonly onLoadSkills?: () => Promise<readonly SkillStudioItemView[]>;
  readonly onRenderPrompt?: (
    slug: string,
    values: Readonly<Record<string, string>>,
  ) => Promise<{
    readonly mode?: SkillStudioMode;
    readonly prompt: string;
  }>;
  readonly onResetBuiltIn: (slug: string) => Promise<SkillStudioItemView>;
  readonly onRunSkill: (payload: SkillStudioRunPayload) => Promise<void> | void;
  readonly onSaveSkill: (
    input: SkillStudioSaveInput,
  ) => Promise<SkillStudioItemView>;
  readonly skills?: readonly SkillStudioItemView[];
}

type FilterTab = "all" | "built_in" | "custom" | "workspace";

interface EditableInputRow {
  defaultValue: string;
  key: string;
  label: string;
  placeholder: string;
  required: boolean;
}

interface EditorDraft {
  body: string;
  category: string;
  description: string;
  inputs: EditableInputRow[];
  isExistingBuiltIn: boolean;
  isNew: boolean;
  mode: SkillStudioMode;
  name: string;
  slashCommand: string;
  title: string;
}

const CATEGORY_PRESETS = [
  "Coding",
  "Daily",
  "Meetings",
  "Data",
  "Research",
  "Writing",
  "Construction",
  "Custom",
] as const;

function slugifyTitle(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
}

function interpolatePromptLocally(
  skill: SkillStudioItemView,
  values: Readonly<Record<string, string>>,
): string {
  const defaults = new Map<string, string>();
  for (const field of skill.inputs) {
    if (field.defaultValue) defaults.set(field.key, field.defaultValue);
  }
  return skill.body.replace(
    /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,47})\s*\}\}/gu,
    (_match, key: string) => {
      const provided = values[key];
      if (typeof provided === "string" && provided.trim().length > 0) {
        return provided.trim();
      }
      return defaults.get(key) ?? `[${key}]`;
    },
  );
}

function makeEmptyDraft(): EditorDraft {
  return {
    body: "",
    category: "Custom",
    description: "",
    inputs: [],
    isExistingBuiltIn: false,
    isNew: true,
    mode: "ask",
    name: "",
    slashCommand: "/",
    title: "",
  };
}

function draftFromSkill(
  skill: SkillStudioItemView,
  mode: "duplicate" | "edit",
): EditorDraft {
  const isDuplicate = mode === "duplicate";
  const nextSlug = isDuplicate ? `${skill.name}-copy` : skill.name;
  return {
    body: skill.body,
    category: skill.category || "Custom",
    description: skill.description,
    inputs: skill.inputs.map((field) => ({
      defaultValue: field.defaultValue ?? "",
      key: field.key,
      label: field.label,
      placeholder: field.placeholder ?? "",
      required: field.required === true,
    })),
    isExistingBuiltIn: !isDuplicate && skill.source === "built_in",
    isNew: isDuplicate,
    mode: skill.mode ?? "ask",
    name: nextSlug,
    slashCommand: isDuplicate ? `/${nextSlug}` : skill.slashCommand,
    title: isDuplicate ? `${skill.title} (Copy)` : skill.title,
  };
}

function modeBadgeLabel(mode: SkillStudioMode | undefined): string {
  if (mode === "build") return "Build";
  if (mode === "plan") return "Plan";
  return "Ask";
}

function sourceBadgeLabel(skill: SkillStudioItemView): string {
  if (skill.source === "workspace") return "Workspace · Read-only";
  if (skill.source === "built_in") {
    return skill.customized ? "Built-in · Customized" : "Built-in";
  }
  return "Custom";
}

function formatVariableKeyLabel(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[_-]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!spaced) return "Input";
  return `${spaced.charAt(0).toUpperCase()}${spaced.slice(1).toLowerCase()}`;
}

function formatSkillInputLabel(field: SkillStudioInputField): string {
  const trimmedLabel = field.label.trim();
  if (trimmedLabel && !/\{\{|\}\}/u.test(trimmedLabel)) {
    return trimmedLabel;
  }
  return formatVariableKeyLabel(field.key);
}

function formatFriendlyPreviewText(
  text: string,
  inputs: readonly SkillStudioInputField[],
): string {
  if (!text.includes("{{")) return text;
  const labelByKey = new Map<string, string>();
  for (const field of inputs) {
    labelByKey.set(field.key, formatSkillInputLabel(field));
  }
  return text.replace(
    /\{\{\s*([A-Za-z][A-Za-z0-9_]{0,47})\s*\}\}/gu,
    (_match, key: string) => labelByKey.get(key) ?? formatVariableKeyLabel(key),
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function SkillsStudioView({
  loading = false,
  onDeleteSkill,
  onLoadSkills,
  onRenderPrompt,
  onResetBuiltIn,
  onRunSkill,
  onSaveSkill,
  skills: controlledSkills,
}: SkillsStudioViewProps) {
  const [internalSkills, setInternalSkills] = useState<
    readonly SkillStudioItemView[]
  >(controlledSkills ?? []);
  const [fetching, setFetching] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterTab>("all");
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [runningSkill, setRunningSkill] = useState<SkillStudioItemView | null>(
    null,
  );
  const [runInputValues, setRunInputValues] = useState<Record<string, string>>(
    {},
  );
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly kind: "error" | "info";
    readonly text: string;
  } | null>(null);
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [pendingProposals, setPendingProposals] = useState<
    readonly SkillProposalGlobalView[]
  >([]);
  const [telemetryBySlug, setTelemetryBySlug] = useState<
    Readonly<Record<string, SkillTelemetryGlobalView>>
  >({});
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const openMenuWrapRef = useRef<HTMLDivElement | null>(null);

  const skills = controlledSkills ?? internalSkills;

  async function refreshProposalsAndTelemetry() {
    const api = window.teyrin?.skills;
    if (!api) return;
    try {
      const [proposals, telemetry] = await Promise.all([
        api.listProposals
          ? api
              .listProposals("pending")
              .catch((): readonly SkillProposalGlobalView[] => [])
          : Promise.resolve([] as readonly SkillProposalGlobalView[]),
        api.telemetry
          ? api.telemetry().catch((): readonly SkillTelemetryGlobalView[] => [])
          : Promise.resolve([] as readonly SkillTelemetryGlobalView[]),
      ]);
      setPendingProposals(Array.isArray(proposals) ? proposals : []);
      if (Array.isArray(telemetry)) {
        const map: Record<string, SkillTelemetryGlobalView> = {};
        for (const item of telemetry) {
          map[item.skillName] = item;
        }
        setTelemetryBySlug(map);
      }
    } catch {
      // Optional enhancement: never block Skills Studio if learning IPC is absent.
    }
  }

  useEffect(() => {
    void refreshProposalsAndTelemetry();
  }, []);

  async function handleApproveProposal(proposal: SkillProposalGlobalView) {
    const api = window.teyrin?.skills;
    if (!api?.approveProposal) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await api.approveProposal({ id: proposal.id });
      setPendingProposals((prev) =>
        prev.filter((item) => item.id !== proposal.id),
      );
      if (!controlledSkills && onLoadSkills) {
        await refreshSkills();
      }
      setFeedback({
        kind: "info",
        text: `Updated "${result.skill.title}" from your suggested refinement.`,
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not apply suggested update."),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDismissProposal(proposal: SkillProposalGlobalView) {
    const api = window.teyrin?.skills;
    if (!api?.dismissProposal) return;
    setBusy(true);
    setFeedback(null);
    try {
      await api.dismissProposal(proposal.id);
      setPendingProposals((prev) =>
        prev.filter((item) => item.id !== proposal.id),
      );
      setFeedback({
        kind: "info",
        text: `Dismissed suggested update for "${proposal.targetSkillTitle}".`,
      });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not dismiss suggestion."),
      });
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!openMenuKey) return undefined;
    function handlePointerDown(event: MouseEvent) {
      if (
        openMenuWrapRef.current &&
        event.target instanceof Node &&
        !openMenuWrapRef.current.contains(event.target)
      ) {
        setOpenMenuKey(null);
      }
    }
    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setOpenMenuKey(null);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenuKey]);

  async function refreshSkills() {
    if (!onLoadSkills) return;
    setFetching(true);
    try {
      const next = await onLoadSkills();
      setInternalSkills(next);
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not load skills."),
      });
    } finally {
      setFetching(false);
    }
  }

  useEffect(() => {
    if (!controlledSkills && onLoadSkills) {
      void refreshSkills();
    }
  }, [controlledSkills, onLoadSkills]);

  const counts = useMemo(() => {
    let builtIn = 0;
    let custom = 0;
    let workspace = 0;
    for (const item of skills) {
      if (item.source === "built_in") builtIn += 1;
      else if (item.source === "custom") custom += 1;
      else if (item.source === "workspace") workspace += 1;
    }
    return { all: skills.length, builtIn, custom, workspace };
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return skills.filter((item) => {
      if (filter !== "all" && item.source !== filter) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.name.toLowerCase().includes(needle) ||
        item.slashCommand.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        item.category.toLowerCase().includes(needle)
      );
    });
  }, [filter, query, skills]);

  function openNewSkill() {
    setFeedback(null);
    setRunningSkill(null);
    setDraft(makeEmptyDraft());
  }

  function openEditSkill(skill: SkillStudioItemView) {
    setFeedback(null);
    setRunningSkill(null);
    setDraft(draftFromSkill(skill, skill.readOnly ? "duplicate" : "edit"));
  }

  function openDuplicateSkill(skill: SkillStudioItemView) {
    setFeedback(null);
    setRunningSkill(null);
    setDraft(draftFromSkill(skill, "duplicate"));
  }

  function handleDraftTitleChange(nextTitle: string) {
    setDraft((prev) => {
      if (!prev) return prev;
      if (!prev.isNew) {
        return { ...prev, title: nextTitle };
      }
      const prevAutoSlug = slugifyTitle(prev.title);
      const nextSlug = slugifyTitle(nextTitle);
      const shouldSyncSlug = prev.name === "" || prev.name === prevAutoSlug;
      return {
        ...prev,
        name: shouldSyncSlug ? nextSlug : prev.name,
        slashCommand: shouldSyncSlug
          ? nextSlug
            ? `/${nextSlug}`
            : "/"
          : prev.slashCommand,
        title: nextTitle,
      };
    });
  }

  function handleAddInputVariable() {
    setDraft((prev) => {
      if (!prev) return prev;
      const nextIdx = prev.inputs.length + 1;
      return {
        ...prev,
        inputs: [
          ...prev.inputs,
          {
            defaultValue: "",
            key: `input_${nextIdx}`,
            label: `Input ${nextIdx}`,
            placeholder: "",
            required: false,
          },
        ],
      };
    });
  }

  function handleUpdateInputVariable(
    index: number,
    patch: Partial<EditableInputRow>,
  ) {
    setDraft((prev) => {
      if (!prev) return prev;
      const next = prev.inputs.map((row, idx) =>
        idx === index ? { ...row, ...patch } : row,
      );
      return { ...prev, inputs: next };
    });
  }

  function handleRemoveInputVariable(index: number) {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        inputs: prev.inputs.filter((_row, idx) => idx !== index),
      };
    });
  }

  function insertVariableToken(key: string) {
    const cleanKey = key.trim();
    if (!cleanKey) return;
    const token = `{{${cleanKey}}}`;
    const el = bodyRef.current;
    setDraft((prev) => {
      if (!prev) return prev;
      if (!el) {
        return { ...prev, body: `${prev.body}${prev.body ? " " : ""}${token}` };
      }
      const start = el.selectionStart ?? prev.body.length;
      const end = el.selectionEnd ?? prev.body.length;
      const nextBody = `${prev.body.slice(0, start)}${token}${prev.body.slice(end)}`;
      return { ...prev, body: nextBody };
    });
  }

  async function handleSaveDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const slug = (draft.name.trim() || slugifyTitle(draft.title)).toLowerCase();
    if (!slug) {
      setFeedback({
        kind: "error",
        text: "Give your skill a title or slash command name before saving.",
      });
      return;
    }
    setBusy(true);
    setFeedback(null);
    try {
      const cleanedInputs: SkillStudioInputField[] = draft.inputs
        .filter((row) => row.key.trim().length > 0)
        .map((row) => ({
          ...(row.defaultValue.trim()
            ? { defaultValue: row.defaultValue.trim() }
            : {}),
          key: row.key.trim(),
          label: row.label.trim() || row.key.trim(),
          ...(row.placeholder.trim()
            ? { placeholder: row.placeholder.trim() }
            : {}),
          ...(row.required ? { required: true } : {}),
        }));

      const saved = await onSaveSkill({
        body: draft.body,
        category: draft.category.trim() || "Custom",
        description: draft.description.trim(),
        inputs: cleanedInputs,
        mode: draft.mode,
        name: slug,
        slashCommand: draft.slashCommand.trim() || `/${slug}`,
        title: draft.title.trim(),
      });

      if (!controlledSkills) {
        if (onLoadSkills) {
          await refreshSkills();
        } else {
          setInternalSkills((prev) => {
            const exists = prev.some((item) => item.name === saved.name);
            return exists
              ? prev.map((item) => (item.name === saved.name ? saved : item))
              : [...prev, saved];
          });
        }
      }
      setDraft(null);
      setFeedback({ kind: "info", text: `Saved "${saved.title}".` });
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not save skill."),
      });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteOrReset(skill: SkillStudioItemView) {
    setBusy(true);
    setFeedback(null);
    try {
      if (skill.source === "built_in") {
        const restored = await onResetBuiltIn(skill.name);
        if (!controlledSkills) {
          if (onLoadSkills) {
            await refreshSkills();
          } else {
            setInternalSkills((prev) =>
              prev.map((item) =>
                item.name === restored.name ? restored : item,
              ),
            );
          }
        }
        setFeedback({
          kind: "info",
          text: `Restored "${restored.title}" to its built-in default.`,
        });
      } else {
        await onDeleteSkill(skill.name);
        if (!controlledSkills) {
          if (onLoadSkills) {
            await refreshSkills();
          } else {
            setInternalSkills((prev) =>
              prev.filter((item) => item.name !== skill.name),
            );
          }
        }
        setFeedback({ kind: "info", text: `Deleted "${skill.title}".` });
      }
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not update skill."),
      });
    } finally {
      setBusy(false);
    }
  }

  async function executeSkillRun(
    skill: SkillStudioItemView,
    values: Readonly<Record<string, string>>,
  ) {
    setBusy(true);
    setFeedback(null);
    try {
      const rendered = onRenderPrompt
        ? await onRenderPrompt(skill.name, values)
        : {
            ...(skill.mode ? { mode: skill.mode } : {}),
            prompt: interpolatePromptLocally(skill, values),
          };
      await onRunSkill({
        ...(rendered.mode ? { mode: rendered.mode } : {}),
        prompt: rendered.prompt,
        skill,
      });
      setRunningSkill(null);
      setRunInputValues({});
    } catch (error) {
      setFeedback({
        kind: "error",
        text: errorText(error, "Could not run skill in chat."),
      });
    } finally {
      setBusy(false);
    }
  }

  function handleRunClick(skill: SkillStudioItemView) {
    if (skill.inputs.length === 0) {
      void executeSkillRun(skill, {});
      return;
    }
    const defaults: Record<string, string> = {};
    for (const field of skill.inputs) {
      defaults[field.key] = field.defaultValue ?? "";
    }
    setDraft(null);
    setRunningSkill(skill);
    setRunInputValues(defaults);
  }

  function handleSubmitRunForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!runningSkill) return;
    void executeSkillRun(runningSkill, runInputValues);
  }

  return (
    <div className="page-scroll skills-studio">
      <section aria-labelledby="skills-heading" className="page-container">
        <header className="page-header skills-studio__header">
          <div className="page-header__text">
            <h1 id="skills-heading">Skills</h1>
            <p>Things you ask for often, ready to run with one click.</p>
          </div>
          <button
            className="skills-btn skills-btn--primary"
            onClick={openNewSkill}
            type="button"
          >
            <Icon name="plus" />
            <span>New skill</span>
          </button>
        </header>

        <div className="skills-toolbar">
          <div className="skills-search">
            <Icon className="skills-search__icon" name="search" />
            <input
              aria-label="Search skills"
              className="skills-search__input"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search skills…"
              type="search"
              value={query}
            />
          </div>

          <div
            aria-label="Filter skills by source"
            className="skills-pills"
            role="tablist"
          >
            {(
              [
                { count: counts.all, id: "all", label: "All" },
                { count: counts.builtIn, id: "built_in", label: "Built-in" },
                { count: counts.custom, id: "custom", label: "Custom" },
                {
                  count: counts.workspace,
                  id: "workspace",
                  label: "Workspace",
                },
              ] as const
            ).map((tab) => (
              <button
                aria-selected={filter === tab.id}
                className="skills-pill"
                data-active={filter === tab.id ? "true" : undefined}
                key={tab.id}
                onClick={() => setFilter(tab.id)}
                role="tab"
                type="button"
              >
                <span>{tab.label}</span>
                <span className="skills-pill__count">{tab.count}</span>
              </button>
            ))}
          </div>
        </div>

        {feedback && (
          <div
            className={`skills-feedback skills-feedback--${feedback.kind}`}
            role="status"
          >
            <span>{feedback.text}</span>
            <button
              aria-label="Dismiss notice"
              className="skills-icon-btn"
              onClick={() => setFeedback(null)}
              type="button"
            >
              <Icon name="close" />
            </button>
          </div>
        )}

        {pendingProposals.length > 0 && (
          <details
            className="skills-proposals"
            data-testid="skill-proposals"
            open
          >
            <summary className="skills-proposals__summary">
              <span>Suggested playbook updates</span>
              <span className="skills-pill__count">
                {pendingProposals.length}
              </span>
            </summary>
            <div className="skills-proposals__list">
              {pendingProposals.map((proposal) => (
                <article
                  className="skills-proposal-card"
                  data-testid="skill-proposal-card"
                  key={proposal.id}
                >
                  <div className="skills-proposal-card__head">
                    <div>
                      <strong>{proposal.targetSkillTitle}</strong>
                      <p className="skills-proposal-card__reason">
                        {proposal.reason}
                      </p>
                    </div>
                    <div className="skills-proposal-card__actions">
                      <button
                        className="skills-btn skills-btn--primary skills-btn--sm"
                        disabled={busy}
                        onClick={() => void handleApproveProposal(proposal)}
                        type="button"
                      >
                        Approve
                      </button>
                      <button
                        className="skills-btn skills-btn--sm"
                        disabled={busy}
                        onClick={() => void handleDismissProposal(proposal)}
                        type="button"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                  <pre className="skills-proposal-card__diff">
                    {proposal.diffPreview}
                  </pre>
                </article>
              ))}
            </div>
          </details>
        )}

        {runningSkill && (
          <form
            aria-label={`Run ${runningSkill.title}`}
            className="skills-runner"
            onSubmit={handleSubmitRunForm}
          >
            <div className="skills-runner__head">
              <div>
                <h2>Run {runningSkill.title}</h2>
                <p className="skills-runner__sub">
                  Fill this in and it starts in a chat.
                </p>
              </div>
              <button
                aria-label="Close run form"
                className="skills-icon-btn"
                onClick={() => setRunningSkill(null)}
                type="button"
              >
                <Icon name="close" />
              </button>
            </div>

            <div className="skills-runner__fields">
              {runningSkill.inputs.map((field) => (
                <label className="skills-field" key={field.key}>
                  <span>
                    {field.label}
                    {field.required ? " *" : ""}
                  </span>
                  {/* Something to paste in needs room; a setting does not. */}
                  {field.required && !field.defaultValue ? (
                    <textarea
                      onChange={(event) =>
                        setRunInputValues((prev) => ({
                          ...prev,
                          [field.key]: event.target.value,
                        }))
                      }
                      placeholder={field.placeholder ?? ""}
                      required
                      rows={5}
                      value={runInputValues[field.key] ?? ""}
                    />
                  ) : (
                    <input
                      onChange={(event) =>
                        setRunInputValues((prev) => ({
                          ...prev,
                          [field.key]: event.target.value,
                        }))
                      }
                      placeholder={
                        field.placeholder ?? field.defaultValue ?? ""
                      }
                      required={field.required}
                      type="text"
                      value={runInputValues[field.key] ?? ""}
                    />
                  )}
                </label>
              ))}
            </div>

            <div className="skills-runner__actions">
              <button
                className="skills-btn"
                onClick={() => setRunningSkill(null)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="skills-btn skills-btn--primary"
                disabled={busy}
                type="submit"
              >
                <Icon name="play" />
                <span>Use in chat</span>
              </button>
            </div>
          </form>
        )}

        {draft && (
          <aside
            aria-label={draft.isNew ? "Create skill" : "Edit skill"}
            className="skills-editor"
          >
            <form
              className="skills-editor__form"
              onSubmit={(event) => void handleSaveDraft(event)}
            >
              <div className="skills-editor__head">
                <div>
                  <h2>
                    {draft.isNew
                      ? "Create skill recipe"
                      : draft.isExistingBuiltIn
                        ? `Customize "${draft.title}"`
                        : `Edit "${draft.title}"`}
                  </h2>
                  <p className="skills-editor__sub">
                    Saved automatically as portable SKILL.md frontmatter +
                    Markdown instructions.
                  </p>
                </div>
                <button
                  aria-label="Close editor"
                  className="skills-icon-btn"
                  onClick={() => setDraft(null)}
                  type="button"
                >
                  <Icon name="close" />
                </button>
              </div>

              <div className="skills-editor__grid">
                <label className="skills-field">
                  <span>Title</span>
                  <input
                    maxLength={100}
                    onChange={(event) =>
                      handleDraftTitleChange(event.target.value)
                    }
                    placeholder="Weekly Release Notes"
                    required
                    type="text"
                    value={draft.title}
                  />
                </label>

                <label className="skills-field">
                  <span>Slash command</span>
                  <input
                    maxLength={65}
                    onChange={(event) => {
                      const raw = event.target.value;
                      const normalized = raw.startsWith("/") ? raw : `/${raw}`;
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              name: prev.isNew
                                ? slugifyTitle(normalized.slice(1))
                                : prev.name,
                              slashCommand: normalized,
                            }
                          : prev,
                      );
                    }}
                    placeholder="/release-notes"
                    required
                    type="text"
                    value={draft.slashCommand}
                  />
                </label>

                <label className="skills-field">
                  <span>Category</span>
                  <select
                    onChange={(event) =>
                      setDraft((prev) =>
                        prev ? { ...prev, category: event.target.value } : prev,
                      )
                    }
                    value={
                      CATEGORY_PRESETS.includes(
                        draft.category as (typeof CATEGORY_PRESETS)[number],
                      )
                        ? draft.category
                        : "Custom"
                    }
                  >
                    {CATEGORY_PRESETS.map((cat) => (
                      <option key={cat} value={cat}>
                        {cat}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="skills-field">
                  <span>Chat mode</span>
                  <select
                    onChange={(event) =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              mode: event.target.value as SkillStudioMode,
                            }
                          : prev,
                      )
                    }
                    value={draft.mode}
                  >
                    <option value="ask">Ask</option>
                    <option value="plan">Plan</option>
                    <option value="build">Build</option>
                  </select>
                </label>
              </div>

              <label className="skills-field">
                <span>Description</span>
                <input
                  maxLength={400}
                  onChange={(event) =>
                    setDraft((prev) =>
                      prev
                        ? { ...prev, description: event.target.value }
                        : prev,
                    )
                  }
                  placeholder="Short one-line summary shown in the gallery."
                  required
                  type="text"
                  value={draft.description}
                />
              </label>

              <div className="skills-vars">
                <div className="skills-vars__head">
                  <span>Variables (optional prompt placeholders)</span>
                  <button
                    className="skills-btn skills-btn--sm"
                    onClick={handleAddInputVariable}
                    type="button"
                  >
                    <Icon name="plus" />
                    <span>Add variable</span>
                  </button>
                </div>

                {draft.inputs.length > 0 && (
                  <div className="skills-vars__list">
                    {draft.inputs.map((row, idx) => (
                      <div className="skills-vars__row" key={`var_${idx}`}>
                        <input
                          aria-label="Variable key"
                          maxLength={48}
                          onChange={(event) =>
                            handleUpdateInputVariable(idx, {
                              key: event.target.value.replace(
                                /[^A-Za-z0-9_]/gu,
                                "",
                              ),
                            })
                          }
                          placeholder="key"
                          type="text"
                          value={row.key}
                        />
                        <input
                          aria-label="Variable label"
                          maxLength={80}
                          onChange={(event) =>
                            handleUpdateInputVariable(idx, {
                              label: event.target.value,
                            })
                          }
                          placeholder="Display label"
                          type="text"
                          value={row.label}
                        />
                        <input
                          aria-label="Default value"
                          maxLength={240}
                          onChange={(event) =>
                            handleUpdateInputVariable(idx, {
                              defaultValue: event.target.value,
                            })
                          }
                          placeholder="Default (optional)"
                          type="text"
                          value={row.defaultValue}
                        />
                        <button
                          className="skills-btn skills-btn--sm"
                          onClick={() => insertVariableToken(row.key)}
                          title={`Insert {{${row.key}}} into instructions`}
                          type="button"
                        >
                          Insert
                        </button>
                        <button
                          aria-label={`Remove variable ${row.key || idx + 1}`}
                          className="skills-icon-btn"
                          onClick={() => handleRemoveInputVariable(idx)}
                          type="button"
                        >
                          <Icon name="trash" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <label className="skills-field">
                <span>Prompt instructions</span>
                <textarea
                  onChange={(event) =>
                    setDraft((prev) =>
                      prev ? { ...prev, body: event.target.value } : prev,
                    )
                  }
                  placeholder="Write clear instructions for Teyrin. Use {{variable}} to insert inputs dynamically."
                  ref={bodyRef}
                  required
                  rows={7}
                  value={draft.body}
                />
              </label>

              <div className="skills-editor__actions">
                <button
                  className="skills-btn"
                  onClick={() => setDraft(null)}
                  type="button"
                >
                  Cancel
                </button>
                <button
                  className="skills-btn skills-btn--primary"
                  disabled={busy}
                  type="submit"
                >
                  <Icon name="check" />
                  <span>{draft.isNew ? "Save skill" : "Save changes"}</span>
                </button>
              </div>
            </form>
          </aside>
        )}

        {loading || fetching ? (
          <div className="skills-empty">Loading skills…</div>
        ) : filteredSkills.length === 0 ? (
          <div className="skills-empty">
            <p>No skills match your current search or filter.</p>
            <button
              className="skills-btn"
              onClick={() => {
                setQuery("");
                setFilter("all");
              }}
              type="button"
            >
              Reset filters
            </button>
          </div>
        ) : (
          <div className="skills-grid">
            {filteredSkills.map((skill) => {
              const cardKey = `${skill.source}:${skill.name}`;
              const menuOpen = openMenuKey === cardKey;
              return (
                <article
                  className="skill-card"
                  data-source={skill.source}
                  key={cardKey}
                >
                  <div className="skill-card__top">
                    <div className="skill-card__heading">
                      <h3 className="skill-card__title">{skill.title}</h3>
                      <code className="skill-card__slash">
                        {skill.slashCommand}
                      </code>
                    </div>
                    <div className="skill-card__badges">
                      <span className="skill-badge">{skill.category}</span>
                      <span className="skill-badge skill-badge--mode">
                        {modeBadgeLabel(skill.mode)}
                      </span>
                    </div>
                  </div>

                  <p className="skill-card__desc">
                    {formatFriendlyPreviewText(skill.description, skill.inputs)}
                  </p>

                  <div className="skill-card__meta">
                    <span
                      className={`skill-source-pill skill-source-pill--${skill.source}`}
                    >
                      {skill.source === "workspace" && <Icon name="shield" />}
                      <span>{sourceBadgeLabel(skill)}</span>
                    </span>
                    {(telemetryBySlug[skill.name]?.runCount ?? 0) > 0 && (
                      <span className="skill-card__vars">
                        Used {telemetryBySlug[skill.name]!.runCount}×
                      </span>
                    )}
                    {skill.inputs.length > 0 && (
                      <span className="skill-card__vars skill-card__vars--friendly">
                        Inputs:{" "}
                        {skill.inputs.map(formatSkillInputLabel).join(" · ")}
                      </span>
                    )}
                  </div>

                  <div className="skill-card__actions skill-card__actions--split">
                    <button
                      className="skills-btn skills-btn--primary skills-btn--sm"
                      disabled={busy}
                      onClick={() => handleRunClick(skill)}
                      type="button"
                    >
                      <Icon name="play" />
                      <span>Use in chat</span>
                    </button>

                    <div
                      className="skill-card__menu-wrap"
                      ref={menuOpen ? openMenuWrapRef : undefined}
                    >
                      <button
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        aria-label={`More actions for ${skill.title}`}
                        className="skills-btn skills-btn--sm"
                        disabled={busy}
                        onClick={() =>
                          setOpenMenuKey((current) =>
                            current === cardKey ? null : cardKey,
                          )
                        }
                        type="button"
                      >
                        <Icon name="more" />
                        <span>More</span>
                      </button>

                      {menuOpen && (
                        <div
                          aria-label={`Actions for ${skill.title}`}
                          className="skill-card__menu"
                          role="menu"
                        >
                          {!skill.readOnly && (
                            <button
                              className="skill-card__menu-item"
                              disabled={busy}
                              onClick={() => {
                                setOpenMenuKey(null);
                                openEditSkill(skill);
                              }}
                              role="menuitem"
                              type="button"
                            >
                              <Icon name="edit" />
                              <span>Edit</span>
                            </button>
                          )}

                          <button
                            className="skill-card__menu-item"
                            disabled={busy}
                            onClick={() => {
                              setOpenMenuKey(null);
                              openDuplicateSkill(skill);
                            }}
                            role="menuitem"
                            type="button"
                          >
                            <Icon name="copy" />
                            <span>Duplicate</span>
                          </button>

                          {skill.source === "built_in" && skill.customized && (
                            <button
                              className="skill-card__menu-item"
                              disabled={busy}
                              onClick={() => {
                                setOpenMenuKey(null);
                                void handleDeleteOrReset(skill);
                              }}
                              role="menuitem"
                              type="button"
                            >
                              <Icon name="refresh" />
                              <span>Reset to default</span>
                            </button>
                          )}

                          {skill.source === "custom" && (
                            <button
                              className="skill-card__menu-item skill-card__menu-item--danger"
                              disabled={busy}
                              onClick={() => {
                                setOpenMenuKey(null);
                                void handleDeleteOrReset(skill);
                              }}
                              role="menuitem"
                              type="button"
                            >
                              <Icon name="trash" />
                              <span>Delete</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
