import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "../../components";
import { errorMessage } from "../../types/app";
import { formatRegionalDateTime } from "../../utils/regional";
import { Switch } from "../Switch";
import { SettingRow } from "./SettingRow";

const VIRTUAL_VIEWPORT_HEIGHT = 320;
const VIRTUAL_ROW_HEIGHT = 56;
const VIRTUAL_OVERSCAN = 6;
const PAGE_LIMIT = 100;

export interface OpenRouterCatalogueCardProps {
  readonly onSelectionSaved: () => void | Promise<void>;
  readonly refreshKey?: string;
}

function formatUpdatedAt(iso?: string): string {
  if (!iso) return "Not fetched yet";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return formatRegionalDateTime(new Date(parsed), undefined, {
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    month: "short",
  });
}

/** "reads 164,000 words at once" is too long for a row, so "164K". */
function formatContextTokens(tokens?: number): string | null {
  if (!tokens || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M context`;
  }
  return tokens >= 1_000
    ? `${Math.round(tokens / 1_000)}K context`
    : `${tokens} context`;
}

const knownPrice = (usd: number | undefined): usd is number =>
  usd !== undefined && Number.isFinite(usd) && usd >= 0;

function formatPrices(item: CatalogueModelView): string {
  const input = item.promptPerMillionTokens;
  const output = item.completionPerMillionTokens;
  if (!knownPrice(input) || !knownPrice(output)) return "no price given";
  if (input === 0 && output === 0) return "free";
  const show = (usd: number) =>
    usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
  return `${show(input)} in, ${show(output)} out`;
}

function describeKey(status: OpenRouterKeyStatusView): string {
  switch (status.status) {
    case "valid":
      return status.limitRemainingUsd !== undefined
        ? `Working, with $${status.limitRemainingUsd.toFixed(2)} left to spend.`
        : "Working.";
    case "not_configured":
      return "No key yet.";
    case "exhausted":
      return "The key has reached its spending limit.";
    case "unauthorised":
      return "OpenRouter did not accept the key. Check it or add a new one.";
    case "forbidden":
      return "OpenRouter’s own settings are blocking this key.";
    case "rate_limited":
      return "OpenRouter is busy. Try again in a minute.";
    default:
      return "OpenRouter could not be reached.";
  }
}

function filterLocally(
  models: readonly CatalogueModelView[],
  query: string,
  requiresTools: boolean,
  requiresVision: boolean,
  requiresReasoning: boolean,
  includeExcluded: boolean,
  excludedSet: ReadonlySet<string>,
): readonly CatalogueModelView[] {
  const needle = query.trim().toLowerCase();
  return models.filter((entry) => {
    if (!includeExcluded && excludedSet.has(entry.modelId)) return false;
    if (requiresTools && !entry.supportsToolCalling) return false;
    if (requiresVision && !entry.supportsImageInput) return false;
    if (requiresReasoning && !entry.supportsReasoning) return false;
    if (!needle) return true;
    return (
      entry.displayName.toLowerCase().includes(needle) ||
      entry.modelId.toLowerCase().includes(needle) ||
      entry.author.toLowerCase().includes(needle)
    );
  });
}

function extractExcludedIds(view: CatalogueView): string[] {
  if (Array.isArray(view.excludedModelIds)) {
    return [...view.excludedModelIds];
  }
  return view.models
    .filter((item) => item.excluded === true)
    .map((item) => item.modelId);
}

function initialDefault(view: CatalogueView): string {
  const excluded = new Set(extractExcludedIds(view));
  return (
    view.defaultModelId ??
    view.selectedModelIds[0] ??
    view.models.find(
      (item) =>
        item.availability === "available" && !excluded.has(item.modelId),
    )?.modelId ??
    ""
  );
}

export function OpenRouterCatalogueCard({
  onSelectionSaved,
  refreshKey,
}: OpenRouterCatalogueCardProps) {
  const [catalogue, setCatalogue] = useState<CatalogueView | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [searching, setSearching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pagedItems, setPagedItems] = useState<
    readonly CatalogueModelView[] | null
  >(null);
  const [pagedTotal, setPagedTotal] = useState(0);
  const [pagedHasMore, setPagedHasMore] = useState(false);
  const [query, setQuery] = useState("");
  const [requiresTools, setRequiresTools] = useState(false);
  const [requiresVision, setRequiresVision] = useState(false);
  const [requiresReasoning, setRequiresReasoning] = useState(false);
  const [showExcluded, setShowExcluded] = useState(true);
  const [excludedIds, setExcludedIds] = useState<readonly string[]>([]);
  const [defaultModelId, setDefaultModelId] = useState("");
  const [scrollTop, setScrollTop] = useState(0);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [checkingKey, setCheckingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<OpenRouterKeyStatusView | null>(
    null,
  );
  const [keyCheckError, setKeyCheckError] = useState<string | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const syncFromView = useCallback((view: CatalogueView) => {
    setCatalogue(view);
    setExcludedIds(extractExcludedIds(view));
    setDefaultModelId(initialDefault(view));
  }, []);

  useEffect(() => {
    let active = true;
    const loader = window.teyrin?.models?.catalogue;
    if (!loader) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorText(null);
    void loader()
      .then((view) => {
        if (!active) return;
        syncFromView(view);
      })
      .catch((error) => {
        if (active) {
          setErrorText(
            errorMessage(error, "The OpenRouter list is unavailable just now."),
          );
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshKey, syncFromView]);

  const excludedSet = useMemo(() => new Set(excludedIds), [excludedIds]);

  useEffect(() => {
    if (!catalogue) return;
    const trimmed = query.trim();
    const searchPageFn = window.teyrin?.models?.searchPage;
    const searchFn = window.teyrin?.models?.search;
    setScrollTop(0);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }

    let active = true;
    if (searchPageFn) {
      setSearching(true);
      void searchPageFn({
        includeExcluded: showExcluded,
        limit: PAGE_LIMIT,
        offset: 0,
        ...(trimmed ? { query: trimmed } : {}),
        ...(requiresTools ? { requiresToolCalling: true } : {}),
        ...(requiresVision ? { requiresImageInput: true } : {}),
        ...(requiresReasoning ? { requiresReasoning: true } : {}),
      })
        .then((page) => {
          if (!active) return;
          setPagedItems(page.items);
          setPagedTotal(page.total);
          setPagedHasMore(page.hasMore);
        })
        .catch(() => {
          if (!active) return;
          const fallback = filterLocally(
            catalogue.models,
            trimmed,
            requiresTools,
            requiresVision,
            requiresReasoning,
            showExcluded,
            excludedSet,
          );
          setPagedItems(fallback);
          setPagedTotal(fallback.length);
          setPagedHasMore(false);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
      return () => {
        active = false;
      };
    }

    const hasFilter = Boolean(
      trimmed || requiresTools || requiresVision || requiresReasoning,
    );
    if (!hasFilter) {
      setPagedItems(null);
      setPagedTotal(catalogue.models.length);
      setPagedHasMore(false);
      setSearching(false);
      return;
    }
    if (!searchFn) {
      const local = filterLocally(
        catalogue.models,
        trimmed,
        requiresTools,
        requiresVision,
        requiresReasoning,
        showExcluded,
        excludedSet,
      );
      setPagedItems(local);
      setPagedTotal(local.length);
      setPagedHasMore(false);
      return;
    }

    setSearching(true);
    void searchFn({
      ...(trimmed ? { query: trimmed } : {}),
      ...(requiresTools ? { requiresToolCalling: true } : {}),
      ...(requiresVision ? { requiresImageInput: true } : {}),
      ...(requiresReasoning ? { requiresReasoning: true } : {}),
    })
      .then((results) => {
        if (!active) return;
        const filtered = showExcluded
          ? results
          : results.filter((entry) => !excludedSet.has(entry.modelId));
        setPagedItems(filtered);
        setPagedTotal(filtered.length);
        setPagedHasMore(false);
      })
      .catch(() => {
        if (!active) return;
        const local = filterLocally(
          catalogue.models,
          trimmed,
          requiresTools,
          requiresVision,
          requiresReasoning,
          showExcluded,
          excludedSet,
        );
        setPagedItems(local);
        setPagedTotal(local.length);
        setPagedHasMore(false);
      })
      .finally(() => {
        if (active) setSearching(false);
      });

    return () => {
      active = false;
    };
  }, [
    catalogue,
    excludedSet,
    query,
    requiresReasoning,
    requiresTools,
    requiresVision,
    showExcluded,
  ]);

  const loadNextPage = useCallback(async () => {
    const searchPageFn = window.teyrin?.models?.searchPage;
    if (!searchPageFn || !pagedHasMore || loadingMore || !pagedItems) return;
    const trimmed = query.trim();
    setLoadingMore(true);
    try {
      const nextPage = await searchPageFn({
        includeExcluded: showExcluded,
        limit: PAGE_LIMIT,
        offset: pagedItems.length,
        ...(trimmed ? { query: trimmed } : {}),
        ...(requiresTools ? { requiresToolCalling: true } : {}),
        ...(requiresVision ? { requiresImageInput: true } : {}),
        ...(requiresReasoning ? { requiresReasoning: true } : {}),
      });
      setPagedItems((prev) => {
        const existing = new Set((prev ?? []).map((item) => item.modelId));
        const appended = nextPage.items.filter(
          (item) => !existing.has(item.modelId),
        );
        return [...(prev ?? []), ...appended];
      });
      setPagedTotal(nextPage.total);
      setPagedHasMore(nextPage.hasMore);
    } finally {
      setLoadingMore(false);
    }
  }, [
    loadingMore,
    pagedHasMore,
    pagedItems,
    query,
    requiresReasoning,
    requiresTools,
    requiresVision,
    showExcluded,
  ]);

  const availableModels = useMemo(() => {
    if (!catalogue) return [];
    return catalogue.models.filter(
      (item) =>
        item.availability === "available" && !excludedSet.has(item.modelId),
    );
  }, [catalogue, excludedSet]);

  const defaultSelectOptions = useMemo(() => {
    const sliced = availableModels.slice(0, 300);
    if (
      defaultModelId &&
      !sliced.some((item) => item.modelId === defaultModelId)
    ) {
      const match = availableModels.find(
        (item) => item.modelId === defaultModelId,
      );
      if (match) return [match, ...sliced];
    }
    return sliced;
  }, [availableModels, defaultModelId]);

  async function handleRefreshCatalogue() {
    const refreshFn = window.teyrin?.models?.refresh;
    if (!refreshFn) return;
    setRefreshing(true);
    setFeedback(null);
    setErrorText(null);
    try {
      const next = await refreshFn();
      syncFromView(next);
      setFeedback(`Up to date, with ${next.models.length} models.`);
      await onSelectionSaved();
    } catch (error) {
      setErrorText(errorMessage(error, "The list could not be updated."));
    } finally {
      setRefreshing(false);
    }
  }

  function toggleExcludeModel(modelId: string) {
    setFeedback(null);
    setErrorText(null);
    if (excludedSet.has(modelId)) {
      const nextExcluded = excludedIds.filter((id) => id !== modelId);
      setExcludedIds(nextExcluded);
      if (!defaultModelId) {
        setDefaultModelId(modelId);
      }
      return;
    }
    const nextExcluded = [...excludedIds, modelId];
    setExcludedIds(nextExcluded);
    if (defaultModelId === modelId) {
      const nextExcludedSet = new Set(nextExcluded);
      const fallbackDefault =
        catalogue?.models.find(
          (item) =>
            item.availability === "available" &&
            !nextExcludedSet.has(item.modelId),
        )?.modelId ?? "";
      setDefaultModelId(fallbackDefault);
    }
  }

  function excludeRetiredSelections() {
    if (!catalogue) return;
    const retired = catalogue.retiredSelections;
    const next = [...new Set([...excludedIds, ...retired])];
    setExcludedIds(next);
    if (retired.includes(defaultModelId)) {
      const nextSet = new Set(next);
      const fallbackDefault =
        catalogue.models.find(
          (item) =>
            item.availability === "available" && !nextSet.has(item.modelId),
        )?.modelId ?? "";
      setDefaultModelId(fallbackDefault);
    }
    setFeedback("Save to finish hiding them.");
  }

  async function handleCheckConnection() {
    const checker = window.teyrin?.models?.checkOpenRouterKeyStatus;
    if (!checker) {
      setKeyCheckError("The key cannot be checked just now.");
      return;
    }
    setCheckingKey(true);
    setKeyCheckError(null);
    try {
      const result = await checker();
      setKeyStatus(result);
    } catch (error) {
      setKeyCheckError(errorMessage(error, "The key could not be checked."));
    } finally {
      setCheckingKey(false);
    }
  }

  async function handleSaveChanges() {
    const setExcludedFn = window.teyrin?.models?.setExcluded;
    const selectFn = window.teyrin?.models?.select;
    if (!catalogue || (!setExcludedFn && !selectFn)) return;
    if (availableModels.length < 1) {
      setErrorText("Keep at least one model switched on.");
      return;
    }
    setSaving(true);
    setFeedback(null);
    setErrorText(null);
    try {
      const effectiveDefault = availableModels.some(
        (item) => item.modelId === defaultModelId,
      )
        ? defaultModelId
        : availableModels[0]?.modelId;
      const next = setExcludedFn
        ? await setExcludedFn({
            ...(effectiveDefault ? { defaultModelId: effectiveDefault } : {}),
            excludedModelIds: excludedIds,
          })
        : await selectFn!({
            ...(effectiveDefault ? { defaultModelId: effectiveDefault } : {}),
            modelIds: availableModels.map((item) => item.modelId),
          });
      syncFromView(next);
      const nextExcludedSet = new Set(extractExcludedIds(next));
      const activeCount = next.models.filter(
        (item) =>
          item.availability === "available" &&
          !nextExcludedSet.has(item.modelId),
      ).length;
      setFeedback(
        `Saved. ${activeCount} models to choose from${nextExcludedSet.size > 0 ? `, ${nextExcludedSet.size} hidden` : ""}.`,
      );
      await onSelectionSaved();
    } catch (error) {
      setErrorText(errorMessage(error, "Your choices could not be saved."));
    } finally {
      setSaving(false);
    }
  }

  if (!catalogue) {
    return loading || errorText ? (
      <section
        aria-labelledby="openrouter-catalogue-heading"
        className="state-card"
      >
        <SettingRow
          detail={loading ? "Loading…" : errorText}
          heading
          id="openrouter-catalogue-heading"
          title="OpenRouter models"
        />
      </section>
    ) : null;
  }

  const baseDisplayed = pagedItems
    ? pagedItems
    : showExcluded
      ? catalogue.models
      : catalogue.models.filter((item) => !excludedSet.has(item.modelId));
  const totalCount = pagedItems ? pagedTotal : baseDisplayed.length;
  const remainingUnloaded = Math.max(0, totalCount - baseDisplayed.length);

  const visibleRowCount = Math.ceil(
    VIRTUAL_VIEWPORT_HEIGHT / VIRTUAL_ROW_HEIGHT,
  );
  const startIndex = Math.max(
    0,
    Math.floor(scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN,
  );
  const endIndex = Math.min(
    baseDisplayed.length,
    startIndex + visibleRowCount + VIRTUAL_OVERSCAN * 2,
  );
  const visibleSlice = baseDisplayed.slice(startIndex, endIndex);
  const topSpacerHeight = startIndex * VIRTUAL_ROW_HEIGHT;
  const bottomSpacerHeight = Math.max(
    0,
    (baseDisplayed.length - endIndex) * VIRTUAL_ROW_HEIGHT,
  );

  const retiredSet = new Set(catalogue.retiredSelections);
  const effectiveDefaultId = availableModels.some(
    (item) => item.modelId === defaultModelId,
  )
    ? defaultModelId
    : (availableModels[0]?.modelId ?? "");
  const hasUnexcludedRetired = catalogue.retiredSelections.some(
    (id) => !excludedSet.has(id),
  );
  const savedExcluded = new Set(extractExcludedIds(catalogue));
  const changed =
    defaultModelId !== initialDefault(catalogue) ||
    savedExcluded.size !== excludedSet.size ||
    excludedIds.some((id) => !savedExcluded.has(id));

  return (
    <section
      aria-labelledby="openrouter-catalogue-heading"
      className="state-card"
    >
      <SettingRow
        detail={[
          `${availableModels.length} to choose from`,
          excludedIds.length > 0 && `${excludedIds.length} hidden`,
          catalogue.fetchedAt
            ? `checked ${formatUpdatedAt(catalogue.fetchedAt)}`
            : "not checked yet",
        ]
          .filter(Boolean)
          .join(" · ")}
        heading
        id="openrouter-catalogue-heading"
        title="OpenRouter models"
      >
        <button
          className="secondary-button"
          disabled={refreshing || saving}
          onClick={() => void handleRefreshCatalogue()}
          type="button"
        >
          {refreshing ? "Checking…" : "Check for new models"}
        </button>
      </SettingRow>

      {!catalogue.fresh && (
        <p className="route-copy" role="status">
          This list is getting old. Teyrin will not pick from it by itself until
          you check for new models.
        </p>
      )}

      {hasUnexcludedRetired && (
        <div className="notice" data-tone="danger" role="alert">
          <span>
            No longer offered by OpenRouter:{" "}
            {catalogue.retiredSelections.join(", ")}
          </span>
          <button
            className="text-button"
            onClick={excludeRetiredSelections}
            type="button"
          >
            Hide them
          </button>
        </div>
      )}

      <SettingRow
        detail="Used when you choose OpenRouter without naming a model."
        title="Usual model"
      >
        <select
          aria-label="Usual OpenRouter model"
          disabled={availableModels.length === 0 || saving}
          onChange={(event) => setDefaultModelId(event.target.value)}
          value={effectiveDefaultId}
        >
          {defaultSelectOptions.map((entry) => (
            <option key={entry.modelId} value={entry.modelId}>
              {entry.displayName}
            </option>
          ))}
        </select>
      </SettingRow>

      <details className="more-options or-catalogue">
        <summary>Choose which models you see</summary>
        <div className="or-catalogue__controls">
          <label className="or-catalogue__search">
            <Icon name="search" />
            <input
              aria-label="Search OpenRouter models"
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search by name or maker"
              type="search"
              value={query}
            />
          </label>
          <div
            aria-label="Filter the list"
            className="or-catalogue__filters"
            role="group"
          >
            {(
              [
                ["Uses tools", requiresTools, setRequiresTools],
                ["Sees pictures", requiresVision, setRequiresVision],
                ["Thinks first", requiresReasoning, setRequiresReasoning],
                ["Show hidden", showExcluded, setShowExcluded],
              ] as const
            ).map(([label, pressed, set]) => (
              <button
                aria-pressed={pressed}
                className="or-catalogue__filter-pill"
                key={label}
                onClick={() => set((prev) => !prev)}
                type="button"
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div
          className="or-catalogue__scroll"
          onScroll={(event) => {
            const target = event.currentTarget;
            setScrollTop(target.scrollTop);
            if (
              pagedHasMore &&
              !loadingMore &&
              target.scrollHeight - (target.scrollTop + target.clientHeight) <
                VIRTUAL_ROW_HEIGHT * 4
            ) {
              void loadNextPage();
            }
          }}
          ref={scrollContainerRef}
        >
          {searching ? (
            <p className="or-catalogue__empty">Searching…</p>
          ) : baseDisplayed.length === 0 ? (
            <p className="or-catalogue__empty">No models match.</p>
          ) : (
            <ul
              aria-label="OpenRouter models"
              className="or-catalogue__list"
              style={{
                paddingBottom: `${bottomSpacerHeight}px`,
                paddingTop: `${topSpacerHeight}px`,
              }}
            >
              {visibleSlice.map((item) => {
                const hidden = excludedSet.has(item.modelId);
                const retired =
                  retiredSet.has(item.modelId) ||
                  item.availability !== "available";
                return (
                  <li
                    className="or-catalogue__row"
                    data-off={hidden || undefined}
                    key={item.modelId}
                    title={item.modelId}
                  >
                    <span className="or-catalogue__row-text">
                      <span className="or-catalogue__row-name">
                        {item.displayName}
                        {retired && (
                          <span className="pill pill--warning">Retired</span>
                        )}
                        {effectiveDefaultId === item.modelId && (
                          <span className="pill">Usual</span>
                        )}
                      </span>
                      <small>
                        {[
                          formatPrices(item),
                          formatContextTokens(item.contextTokens),
                          item.supportsImageInput && "sees pictures",
                          item.supportsReasoning && "thinks first",
                          !item.supportsToolCalling && "no tools",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    </span>
                    <Switch
                      checked={!hidden}
                      disabled={saving}
                      label={`Show ${item.displayName}`}
                      onChange={() => toggleExcludeModel(item.modelId)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <p className="or-catalogue__foot">
          Prices are per million tokens, about 750,000 words.
          {pagedHasMore && remainingUnloaded > 0 && (
            <button
              className="text-button"
              disabled={loadingMore}
              onClick={() => void loadNextPage()}
              type="button"
            >
              {loadingMore ? "Loading…" : `Show more (${remainingUnloaded})`}
            </button>
          )}
        </p>
        {catalogue.truncated && (
          <p className="route-copy">
            Only the first {catalogue.ceiling ?? 2_000} of{" "}
            {catalogue.totalCount ?? catalogue.models.length} models are listed.
            Search to find others.
          </p>
        )}
      </details>

      <details
        className="more-options"
        data-testid="openrouter-diagnostics"
        open={Boolean(catalogue.lastRefreshError)}
      >
        <summary>Your key</summary>
        <SettingRow
          detail={
            <span data-testid="openrouter-key-status">
              {keyCheckError ??
                (keyStatus
                  ? describeKey(keyStatus)
                  : "Check that it works and how much is left. This is free.")}
            </span>
          }
          title="OpenRouter key"
        >
          <button
            className="secondary-button"
            data-testid="openrouter-check-connection"
            disabled={checkingKey}
            onClick={() => void handleCheckConnection()}
            type="button"
          >
            {checkingKey ? "Checking…" : "Check key"}
          </button>
        </SettingRow>
        {catalogue.lastRefreshError && (
          <p className="route-copy" role="status">
            The last check did not work. {catalogue.lastRefreshError.reason}{" "}
            {catalogue.lastRefreshError.remedy}
          </p>
        )}
      </details>

      {changed && (
        <div className="setting-save">
          <span>
            {availableModels.length < 1
              ? "Keep at least one model switched on."
              : "You have changes to save."}
          </span>
          <button
            className="text-button"
            disabled={saving}
            onClick={() => syncFromView(catalogue)}
            type="button"
          >
            Undo
          </button>
          <button
            className="primary-button"
            disabled={availableModels.length < 1 || saving || refreshing}
            onClick={() => void handleSaveChanges()}
            type="button"
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
        </div>
      )}
      {errorText && (
        <p className="memory-feedback" role="alert">
          {errorText}
        </p>
      )}
      {feedback && (
        <p className="memory-feedback" role="status">
          {feedback}
        </p>
      )}
    </section>
  );
}
