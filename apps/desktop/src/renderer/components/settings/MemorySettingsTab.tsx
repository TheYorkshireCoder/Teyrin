import { useEffect, useMemo, useState } from "react";

import { Icon } from "../../components";
import { errorMessage, relativeTime } from "../../types/app";
import { SettingRow } from "./SettingRow";
import { MemoryAddForm, type MemoryAddFormInput } from "./memory-add-form";
import { MemoryConflictPanel } from "./memory-conflict-panel";
import {
  MemoryExportModal,
  type MemoryExportPayload,
} from "./memory-export-modal";
import { MemoryImportModal } from "./memory-import-modal";
import { MemoryItemRow } from "./memory-item-row";
import { MemoryStatusHeader } from "./memory-status-header";
import {
  buildFallbackOwnerProfile,
  CORE_CATEGORIES,
  extractConflictGroups,
  formatCategoryLabel,
  normalizeScope,
  scopeLabel,
  type ActiveProjectSummary,
  type ExtendedMemoryItemView,
  type LocalOnlyMemoryApiExtension,
  type MemoryScopeFilter,
  type MemoryScopeValue,
} from "./memory-types";

export interface MemorySettingsTabProps {
  readonly onOpenBackupTab?: () => void;
}

export function MemorySettingsTab({
  onOpenBackupTab,
}: MemorySettingsTabProps = {}) {
  const [state, setState] = useState<FounderMemoryStateView | null>(null);
  const [activeProject, setActiveProject] =
    useState<ActiveProjectSummary | null>(null);
  const [projectsById, setProjectsById] = useState<
    Readonly<Record<string, string>>
  >({});

  const [localOnlyOverrides, setLocalOnlyOverrides] = useState<
    Readonly<Record<string, boolean>>
  >({});

  // Search & filters
  const [searchQuery, setSearchQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<MemoryScopeFilter>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [showSuperseded, setShowSuperseded] = useState(false);

  // In-place card editing
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [editScope, setEditScope] = useState<MemoryScopeValue>("user_private");
  const [editPinned, setEditPinned] = useState(false);

  // Per-card details (Why? & History timeline)
  const [whyText, setWhyText] = useState<Readonly<Record<string, string>>>({});
  const [whyOpen, setWhyOpen] = useState<Readonly<Record<string, boolean>>>({});
  const [historyOpen, setHistoryOpen] = useState<
    Readonly<Record<string, boolean>>
  >({});

  // Export / Import modals
  const [exportDialog, setExportDialog] = useState<MemoryExportPayload | null>(
    null,
  );
  const [importDialogOpen, setImportDialogOpen] = useState(false);

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [customInstructions, setCustomInstructions] = useState("");
  const [savedInstructions, setSavedInstructions] = useState("");
  const [savingInstructions, setSavingInstructions] = useState(false);

  useEffect(() => {
    const memoryApi = window.teyrin?.memory;
    if (memoryApi) {
      void memoryApi
        .getState()
        .then(setState)
        .catch(() => setStatus("Memory could not be loaded."));
      void memoryApi
        .getGlobalInstructions?.()
        .then((text) => {
          setCustomInstructions(text);
          setSavedInstructions(text);
        })
        .catch(() => undefined);
    }
    const projectApi = window.teyrin?.project;
    if (projectApi?.getCatalogue) {
      void projectApi
        .getCatalogue()
        .then((catalogue) => {
          const map: Record<string, string> = {};
          for (const proj of catalogue.projects) {
            map[proj.id] = proj.name;
          }
          setProjectsById(map);
          const selected =
            catalogue.projects.find((p) => p.selected) ??
            catalogue.projects.find(
              (p) => p.id === catalogue.selectedProjectId,
            );
          setActiveProject(
            selected ? { id: selected.id, name: selected.name } : null,
          );
        })
        .catch(() => undefined);
    }
  }, []);

  const api = window.teyrin?.memory;

  async function runAction(
    fn: () => Promise<FounderMemoryStateView>,
    doneMessage: string,
  ) {
    setBusy(true);
    setStatus(null);
    try {
      setState(await fn());
      setStatus(doneMessage);
    } catch (error) {
      setStatus(errorMessage(error, "Memory could not be updated."));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveCustomInstructions() {
    if (!api?.setGlobalInstructions) return;
    setSavingInstructions(true);
    setStatus(null);
    try {
      const persisted = await api.setGlobalInstructions(customInstructions);
      setCustomInstructions(persisted);
      setSavedInstructions(persisted);
      setStatus(
        persisted.trim()
          ? "Saved custom instructions for all chats and projects."
          : "Cleared custom instructions.",
      );
    } catch (error) {
      setStatus(errorMessage(error, "Custom instructions could not be saved."));
    } finally {
      setSavingInstructions(false);
    }
  }

  async function addMemory(input: MemoryAddFormInput) {
    if (!api) return;
    await runAction(
      () =>
        api.remember({
          text: input.text,
          category: input.category,
          scope: input.scope,
          ...(input.scope === "workspace_private" && activeProject
            ? { projectId: activeProject.id }
            : {}),
          pinned: input.pinned,
          ...(input.localOnly ? { localOnly: true } : {}),
        } as Parameters<typeof api.remember>[0]),
      input.localOnly
        ? "Saved to memory (Local-only — never sent to cloud models)."
        : "Saved to memory.",
    );
  }

  async function saveEdit(id: string) {
    const text = editText.trim();
    if (!text || !api) return;
    await runAction(
      () =>
        api.edit({
          recordId: id,
          text,
          scope: editScope,
          pinned: editPinned,
        }),
      "Memory updated.",
    );
    setEditingId(null);
    setEditText("");
  }

  function isItemLocalOnly(item: MemoryItemView): boolean {
    if (Object.prototype.hasOwnProperty.call(localOnlyOverrides, item.id)) {
      return Boolean(localOnlyOverrides[item.id]);
    }
    return Boolean((item as ExtendedMemoryItemView).localOnly);
  }

  async function toggleLocalOnly(item: MemoryItemView) {
    const nextLocalOnly = !isItemLocalOnly(item);
    const localOnlyApi = (
      window.teyrin as
        { readonly memory?: LocalOnlyMemoryApiExtension } | undefined
    )?.memory;
    setBusy(true);
    setStatus(null);
    setLocalOnlyOverrides((prev) => ({ ...prev, [item.id]: nextLocalOnly }));
    try {
      if (typeof localOnlyApi?.setLocalOnly === "function") {
        const result = await localOnlyApi.setLocalOnly(item.id, nextLocalOnly);
        if (result && typeof result === "object" && "items" in result) {
          setState(result);
          setLocalOnlyOverrides((prev) => {
            const copy = { ...prev };
            delete copy[item.id];
            return copy;
          });
        } else if (api?.getState) {
          const refreshed = await api.getState().catch(() => null);
          if (refreshed) setState(refreshed);
        }
      }
      setStatus(
        nextLocalOnly
          ? "Locked to local models only — this memory will never be sent to cloud providers."
          : "Unlocked — this memory can be used across eligible models again.",
      );
    } catch (error) {
      setLocalOnlyOverrides((prev) => ({ ...prev, [item.id]: !nextLocalOnly }));
      setStatus(errorMessage(error, "Could not update local-only setting."));
    } finally {
      setBusy(false);
    }
  }

  async function togglePin(item: MemoryItemView) {
    if (!api) return;
    const nextPinned = !item.pinned;
    await runAction(
      () => api.setPinned({ recordId: item.id, pinned: nextPinned }),
      nextPinned ? "Pinned to Core Owner Profile." : "Unpinned memory.",
    );
  }

  async function toggleWhy(item: MemoryItemView) {
    if (whyOpen[item.id]) {
      setWhyOpen((prev) => ({ ...prev, [item.id]: false }));
      return;
    }
    if (whyText[item.id] || item.why) {
      if (!whyText[item.id] && item.why) {
        setWhyText((prev) => ({ ...prev, [item.id]: item.why }));
      }
      setWhyOpen((prev) => ({ ...prev, [item.id]: true }));
      return;
    }
    if (!api) return;
    try {
      const reason = await api.whyUsed(item.id);
      setWhyText((prev) => ({ ...prev, [item.id]: reason }));
      setWhyOpen((prev) => ({ ...prev, [item.id]: true }));
    } catch {
      setStatus("Could not inspect memory details.");
    }
  }

  async function handleResolveConflict(
    keepRecordId: string,
    group: MemoryConflictGroupView,
  ) {
    if (!api) return;
    const supersedeRecordIds = group.records
      .map((record) => record.id)
      .filter((id) => id !== keepRecordId);
    await runAction(
      () => api.resolveConflict({ keepRecordId, supersedeRecordIds }),
      "Conflict resolved.",
    );
  }

  async function handleKeepAllConflict(group: MemoryConflictGroupView) {
    if (!api) return;
    const keepAllRecordIds = group.records.map((record) => record.id);
    if (keepAllRecordIds.length === 0) return;
    await runAction(
      () => api.resolveConflict({ keepAllRecordIds }),
      group.records.length === 2
        ? "Kept both memories active."
        : "Kept all memories active.",
    );
  }

  async function handleOpenExport() {
    if (!api) return;
    setBusy(true);
    setStatus(null);
    try {
      const exported = await api.exportMarkdown();
      setExportDialog(exported);
    } catch (error) {
      setStatus(errorMessage(error, "Could not export memory."));
    } finally {
      setBusy(false);
    }
  }

  async function handleRespondCrossProjectPrompt(enable: boolean) {
    const responder =
      api?.respondCrossProjectPrompt ??
      window.teyrin?.memoryRespondCrossProjectPrompt;
    if (!responder && !api?.setCrossProjectRecall) return;
    await runAction(
      () =>
        responder ? responder({ enable }) : api!.setCrossProjectRecall(enable),
      enable
        ? "Teyrin can look back at chats in every project."
        : "Teyrin only looks back at chats in the same project.",
    );
  }

  async function handleDismissAllCandidates() {
    if (!api) return;
    const rawCandidates = (state?.items ?? []).filter(
      (item) => item.status === "candidate",
    );
    if (rawCandidates.length === 0) return;
    setBusy(true);
    setStatus(null);
    try {
      let latest: FounderMemoryStateView | undefined;
      for (const candidate of rawCandidates) {
        latest = await api.dismiss(candidate.id);
      }
      if (latest) setState(latest);
      setStatus("Cleared all suggested memories.");
    } catch (error) {
      setStatus(errorMessage(error, "Could not clear all suggested memories."));
    } finally {
      setBusy(false);
    }
  }

  const allItems = state?.items ?? [];
  const activeSaved = useMemo(
    () =>
      allItems.filter(
        (item) =>
          item.status !== "candidate" &&
          item.status !== "forgotten" &&
          item.status !== "superseded",
      ),
    [allItems],
  );
  const candidates = useMemo(() => {
    const savedTexts = new Set(
      activeSaved.map((item) => item.text.trim().toLowerCase()),
    );
    const seen = new Set<string>();
    const deduped = [];
    for (const item of allItems) {
      if (item.status !== "candidate") continue;
      const key = item.text.trim().toLowerCase();
      if (savedTexts.has(key) || seen.has(key)) continue;
      seen.add(key);
      deduped.push(item);
    }
    return deduped;
  }, [activeSaved, allItems]);
  const supersededItems = useMemo(
    () => allItems.filter((item) => item.status === "superseded"),
    [allItems],
  );
  const conflictGroups = useMemo(() => extractConflictGroups(state), [state]);

  const savedPool = useMemo(
    () => (showSuperseded ? [...activeSaved, ...supersededItems] : activeSaved),
    [activeSaved, supersededItems, showSuperseded],
  );

  const scopeCounts = useMemo(() => {
    let global = 0;
    let project = 0;
    let pinned = 0;
    let localOnly = 0;
    for (const item of savedPool) {
      if (normalizeScope(item.scope) === "workspace_private") {
        if (
          !activeProject ||
          !item.projectId ||
          item.projectId === activeProject.id
        ) {
          project += 1;
        }
      } else {
        global += 1;
      }
      if (item.pinned) pinned += 1;
      const locked = Object.prototype.hasOwnProperty.call(
        localOnlyOverrides,
        item.id,
      )
        ? Boolean(localOnlyOverrides[item.id])
        : Boolean((item as ExtendedMemoryItemView).localOnly);
      if (locked) localOnly += 1;
    }
    return { all: savedPool.length, global, localOnly, pinned, project };
  }, [savedPool, activeProject, localOnlyOverrides]);

  const availableCategories = useMemo(() => {
    const known = new Set<string>(CORE_CATEGORIES.map((c) => c.value));
    const extras: { readonly value: string; readonly label: string }[] = [];
    for (const item of savedPool) {
      const lower = item.category.trim().toLowerCase();
      if (lower && !known.has(lower)) {
        known.add(lower);
        extras.push({ value: lower, label: formatCategoryLabel(lower) });
      }
    }
    return [...CORE_CATEGORIES, ...extras];
  }, [savedPool]);

  const filteredSaved = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return savedPool
      .filter((item) => {
        const normalizedScope = normalizeScope(item.scope);
        if (scopeFilter === "global" && normalizedScope !== "user_private") {
          return false;
        }
        if (scopeFilter === "project") {
          if (normalizedScope !== "workspace_private") return false;
          if (
            activeProject &&
            item.projectId &&
            item.projectId !== activeProject.id
          ) {
            return false;
          }
        }
        if (scopeFilter === "pinned" && !item.pinned) return false;
        if (scopeFilter === "local_only") {
          const locked = Object.prototype.hasOwnProperty.call(
            localOnlyOverrides,
            item.id,
          )
            ? Boolean(localOnlyOverrides[item.id])
            : Boolean((item as ExtendedMemoryItemView).localOnly);
          if (!locked) return false;
        }
        if (
          categoryFilter !== "all" &&
          item.category.trim().toLowerCase() !== categoryFilter
        ) {
          return false;
        }
        if (query) {
          const haystack =
            `${item.text} ${item.category} ${scopeLabel(item.scope)} ${item.source}`.toLowerCase();
          if (!haystack.includes(query)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        if (pinDiff !== 0) return pinDiff;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }, [
    savedPool,
    scopeFilter,
    categoryFilter,
    searchQuery,
    activeProject,
    localOnlyOverrides,
  ]);

  const fallbackProfileLines = useMemo(
    () => buildFallbackOwnerProfile(allItems),
    [allItems],
  );
  const ownerProfileSummary = state?.ownerProfileSummary?.trim();
  const hasOwnerProfile =
    Boolean(ownerProfileSummary) || fallbackProfileLines.length > 0;

  return (
    <div className="settings-stack memory-studio">
      {state?.crossProjectRecallPromptPending && (
        <section
          aria-label="Search past chats across all projects?"
          className="state-card memory-cross-project-prompt"
          data-testid="cross-project-recall-banner"
          role="region"
        >
          <div className="memory-cross-project-prompt__copy">
            <strong>Search past chats across all projects?</strong>
            <p className="route-copy">
              Let Teyrin find relevant facts and decisions from chats in your
              other projects when you ask. Private, Incognito and Google
              Workspace isolated chats are always excluded.
            </p>
          </div>
          <div className="memory-cross-project-prompt__actions">
            <button
              className="primary-button"
              data-testid="cross-project-prompt-turn-on"
              disabled={busy}
              onClick={() => void handleRespondCrossProjectPrompt(true)}
              type="button"
            >
              Turn on
            </button>
            <button
              className="secondary-button"
              data-testid="cross-project-prompt-keep-separate"
              disabled={busy}
              onClick={() => void handleRespondCrossProjectPrompt(false)}
              type="button"
            >
              Keep separate
            </button>
          </div>
        </section>
      )}

      <MemoryStatusHeader
        busy={busy}
        conflictCount={conflictGroups.length}
        fallbackProfileLines={fallbackProfileLines}
        hasApi={Boolean(api)}
        hasOwnerProfile={hasOwnerProfile}
        onOpenBackupTab={onOpenBackupTab}
        onOpenExport={() => void handleOpenExport()}
        onOpenImport={() => {
          setImportDialogOpen(true);
          setStatus(null);
        }}
        onToggleAutomatic={(next) => {
          if (!api) return;
          void runAction(
            () => api.setAutomaticPreference(next),
            next === "off"
              ? "Teyrin will not remember anything new."
              : "Teyrin will remember useful things.",
          );
        }}
        onToggleCrossProjectRecall={(enabled) => {
          if (!api) return;
          void runAction(
            () => api.setCrossProjectRecall(enabled),
            enabled
              ? "Teyrin can look back at chats in every project."
              : "Teyrin only looks back at chats in the same project.",
          );
        }}
        ownerProfileSummary={ownerProfileSummary}
        state={state}
      />

      {status && (
        <p className="memory-feedback" role="status">
          {status}
        </p>
      )}

      <section
        aria-labelledby="custom-instructions-heading"
        className="state-card"
      >
        <SettingRow
          detail="Teyrin follows this in every chat and project."
          heading
          id="custom-instructions-heading"
          title="How should Teyrin answer you?"
        />
        <textarea
          aria-label="Custom instructions"
          data-testid="custom-instructions-input"
          onChange={(event) => setCustomInstructions(event.target.value)}
          placeholder="Use plain British English and keep it short."
          rows={4}
          value={customInstructions}
        />
        <div className="form__actions">
          <button
            className="secondary-button"
            data-testid="save-custom-instructions-btn"
            disabled={
              savingInstructions ||
              !api?.setGlobalInstructions ||
              customInstructions === savedInstructions
            }
            onClick={() => void handleSaveCustomInstructions()}
            type="button"
          >
            {savingInstructions ? "Saving…" : "Save"}
          </button>
          {customInstructions.trim() && (
            <button
              className="secondary-button"
              disabled={savingInstructions || !api?.setGlobalInstructions}
              onClick={() => setCustomInstructions("")}
              type="button"
            >
              Clear
            </button>
          )}
        </div>
      </section>

      <MemoryConflictPanel
        busy={busy}
        conflictGroups={conflictGroups}
        onKeepAll={(group) => void handleKeepAllConflict(group)}
        onResolve={(keepId, group) => void handleResolveConflict(keepId, group)}
      />

      {/* Suggested Memories (Candidates) */}
      {candidates.length > 0 && (
        <section className="state-card" aria-labelledby="candidates-heading">
          <div className="panel-card__head">
            <div>
              <h2 id="candidates-heading">Worth remembering?</h2>
              <p className="route-copy">
                These came from files, code or websites Teyrin read, so it
                checks with you first.
              </p>
            </div>
            <button
              className="secondary-button"
              data-testid="dismiss-all-candidates-btn"
              disabled={busy}
              onClick={() => void handleDismissAllCandidates()}
              type="button"
            >
              Dismiss all
            </button>
          </div>
          <ul className="item-list">
            {candidates.map((item) => (
              <li className="item-row memory-card" key={item.id}>
                <div className="item-row__main">
                  <div className="memory-card__badges">
                    <span
                      className={
                        normalizeScope(item.scope) === "workspace_private"
                          ? "pill pill--accent"
                          : "pill"
                      }
                    >
                      {scopeLabel(item.scope)}
                    </span>
                    <span className="pill">
                      {formatCategoryLabel(item.category)}
                    </span>
                    <span className="muted memory-card__time">
                      Suggested {relativeTime(item.updatedAt)}
                    </span>
                  </div>
                  <span className="memory-card__text">{item.text}</span>
                </div>
                <div className="item-row__actions">
                  <button
                    className="primary-button memory-compact-btn"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => api!.confirm(item.id),
                        "Memory confirmed.",
                      )
                    }
                    type="button"
                  >
                    Keep
                  </button>
                  <button
                    className="text-button"
                    disabled={busy}
                    onClick={() =>
                      void runAction(
                        () => api!.dismiss(item.id),
                        "Suggestion dismissed.",
                      )
                    }
                    type="button"
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Saved Memories + Search & Filter Bar */}
      <section className="state-card" aria-labelledby="saved-memories-heading">
        <div className="memory-saved-head">
          <h2 id="saved-memories-heading">What Teyrin remembers</h2>
          {supersededItems.length > 0 && (
            <label className="memory-switch-label memory-switch-label--compact">
              <input
                checked={showSuperseded}
                onChange={(event) => setShowSuperseded(event.target.checked)}
                type="checkbox"
              />
              <span>Show replaced ones ({supersededItems.length})</span>
            </label>
          )}
        </div>

        <MemoryAddForm
          activeProject={activeProject}
          busy={busy}
          onSubmit={addMemory}
        />

        {savedPool.length > 5 && (
          <div className="memory-filter-bar">
            <div className="memory-search-wrap">
              <Icon className="memory-search-icon" name="search" />
              <input
                aria-label="Search memories"
                className="memory-search-input"
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="Search"
                type="search"
                value={searchQuery}
              />
            </div>

            <div
              aria-label="Filter by scope"
              className="memory-filter-row"
              role="group"
            >
              {(
                [
                  { id: "all", label: `All (${scopeCounts.all})` },
                  { id: "global", label: `Everywhere (${scopeCounts.global})` },
                  {
                    id: "project",
                    label: `This project (${scopeCounts.project})`,
                  },
                  { id: "pinned", label: `Pinned (${scopeCounts.pinned})` },
                  {
                    id: "local_only",
                    label: `Only on this computer (${scopeCounts.localOnly})`,
                  },
                ] as const
              ).map((pill) => (
                <button
                  aria-pressed={scopeFilter === pill.id}
                  className={
                    scopeFilter === pill.id
                      ? "memory-filter-pill memory-filter-pill--active"
                      : "memory-filter-pill"
                  }
                  key={pill.id}
                  onClick={() => setScopeFilter(pill.id)}
                  type="button"
                >
                  {pill.label}
                </button>
              ))}
            </div>

            <div
              aria-label="Filter by category"
              className="memory-filter-row"
              role="group"
            >
              <button
                aria-pressed={categoryFilter === "all"}
                className={
                  categoryFilter === "all"
                    ? "memory-filter-pill memory-filter-pill--active"
                    : "memory-filter-pill"
                }
                onClick={() => setCategoryFilter("all")}
                type="button"
              >
                All categories
              </button>
              {availableCategories.map((cat) => (
                <button
                  aria-pressed={categoryFilter === cat.value}
                  className={
                    categoryFilter === cat.value
                      ? "memory-filter-pill memory-filter-pill--active"
                      : "memory-filter-pill"
                  }
                  key={cat.value}
                  onClick={() => setCategoryFilter(cat.value)}
                  type="button"
                >
                  {cat.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {filteredSaved.length === 0 ? (
          <p className="muted">
            {savedPool.length === 0 ? "Nothing yet." : "Nothing matches."}
          </p>
        ) : (
          <ul className="item-list memory-card-list">
            {filteredSaved.map((item) => (
              <MemoryItemRow
                busy={busy}
                editPinned={editPinned}
                editScope={editScope}
                editText={editText}
                isEditing={editingId === item.id}
                isHistoryOpen={Boolean(historyOpen[item.id])}
                isLocalOnly={isItemLocalOnly(item)}
                isWhyOpen={Boolean(whyOpen[item.id])}
                item={item}
                key={item.id}
                onCancelEdit={() => setEditingId(null)}
                onEditPinnedChange={setEditPinned}
                onEditScopeChange={setEditScope}
                onEditTextChange={setEditText}
                onForget={(target) =>
                  void runAction(() => api!.forget(target.id), "Forgotten.")
                }
                onSaveEdit={(id) => void saveEdit(id)}
                onStartEdit={(target) => {
                  setEditingId(target.id);
                  setEditText(target.text);
                  setEditScope(normalizeScope(target.scope));
                  setEditPinned(Boolean(target.pinned));
                }}
                onToggleHistory={(id) =>
                  setHistoryOpen((prev) => ({
                    ...prev,
                    [id]: !prev[id],
                  }))
                }
                onToggleLocalOnly={(target) => void toggleLocalOnly(target)}
                onTogglePin={(target) => void togglePin(target)}
                onToggleWhy={(target) => void toggleWhy(target)}
                projectLabel={
                  item.projectId && projectsById[item.projectId]
                    ? projectsById[item.projectId]
                    : undefined
                }
                resolvedWhy={whyText[item.id] ?? item.why}
              />
            ))}
          </ul>
        )}
      </section>

      {exportDialog && (
        <MemoryExportModal
          exportDialog={exportDialog}
          onClose={() => setExportDialog(null)}
          onDownloaded={(message) => setStatus(message)}
        />
      )}

      {importDialogOpen && (
        <MemoryImportModal
          activeProject={activeProject}
          api={api}
          busy={busy}
          onBusyChange={setBusy}
          onClose={() => setImportDialogOpen(false)}
          onImported={(refreshedState, message) => {
            setState(refreshedState);
            setStatus(message);
            setImportDialogOpen(false);
          }}
        />
      )}
    </div>
  );
}
