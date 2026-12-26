import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ModelOption } from "../types/app";
import { setChatPace, useChatPace } from "../services/chat-pace";
import {
  toggleFavouriteModel,
  useFavouriteModels,
} from "../services/favourite-models";
import { modelFacts } from "../types/model-facts";
import { Choice } from "./Choice";

const MAX_RESULTS = 60;

interface ModelSearchPanelProps {
  /** The short list shown first, before anything is typed. */
  readonly recommended: readonly ModelOption[];
  readonly options: readonly ModelOption[];
  readonly selectedValue: string;
  readonly onSelect: (value: string) => void;
  readonly onClose: () => void;
}

function matchesQuery(option: ModelOption, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const haystack =
    `${option.label} ${option.modelId ?? ""} ${option.group ?? ""}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function canFavourite(option: ModelOption): boolean {
  return option.value !== "auto" && Boolean(option.group);
}

function sectionFor(
  option: ModelOption,
  favourites: ReadonlySet<string>,
  recommended: ReadonlySet<string>,
): string {
  if (option.value === "auto") return "Let Teyrin choose";
  if (favourites.has(option.value) && canFavourite(option)) return "Favourites";
  if (!option.group) return "Or set the balance for this chat";
  if (recommended.has(option.value)) return "Recommended";
  if (option.subscription) return "Subscriptions";
  if (option.local) return "On this computer";
  return option.group ?? "Other";
}

/**
 * The model picker: Auto and a short recommended list first, everything else
 * below or a few letters away, each with its speed, cost and where it runs.
 */
export function ModelSearchPanel({
  recommended,
  options,
  selectedValue,
  onSelect,
  onClose,
}: ModelSearchPanelProps) {
  const pace = useChatPace();
  const favourites = useFavouriteModels();
  const panelRef = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [maxHeight, setMaxHeight] = useState<number | undefined>(undefined);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const updateMaxHeight = () => {
      const parentTop =
        panelRef.current?.parentElement?.getBoundingClientRect().top;
      if (
        typeof parentTop !== "number" ||
        !Number.isFinite(parentTop) ||
        parentTop <= 0
      ) {
        return;
      }
      // Keep the upward-opening picker clear of the top header bar on centred home views.
      const available = Math.floor(parentTop - 72);
      setMaxHeight(Math.max(220, Math.min(460, available)));
    };
    updateMaxHeight();
    window.addEventListener("resize", updateMaxHeight);
    return () => window.removeEventListener("resize", updateMaxHeight);
  }, []);

  useEffect(() => {
    const closeOutside = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (
        !panelRef.current?.contains(target) &&
        !target?.closest("[data-model-picker]")
      ) {
        onClose();
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [onClose]);

  useEffect(() => {
    panelRef.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const suggested = useMemo(
    () => new Set(query.trim() ? [] : recommended.map(({ value }) => value)),
    [query, recommended],
  );

  const { results, total } = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const matched = options.filter((option) => matchesQuery(option, terms));
    const rank = (option: ModelOption) =>
      option.value === "auto"
        ? 0
        : favourites.has(option.value) && canFavourite(option)
          ? 1
          : suggested.has(option.value)
            ? 2
            : !option.group
              ? 3
              : option.subscription
                ? 4
                : option.local
                  ? 5
                  : 6;
    const sorted = matched
      .map((option, index) => ({ index, option }))
      .sort(
        (left, right) =>
          rank(left.option) - rank(right.option) || left.index - right.index,
      )
      .map(({ option }) => option);
    return { results: sorted.slice(0, MAX_RESULTS), total: sorted.length };
  }, [favourites, options, query, suggested]);

  const clamped =
    results.length > 0 ? Math.min(activeIndex, results.length - 1) : 0;

  function choose(option: ModelOption | undefined) {
    if (!option) return;
    onSelect(option.value);
    onClose();
  }

  let lastSection: string | undefined;
  return (
    <div
      aria-label="Choose a model"
      className="composer-popup model-search"
      ref={panelRef}
      style={maxHeight !== undefined ? { maxHeight } : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          setActiveIndex(Math.min(clamped + 1, results.length - 1));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setActiveIndex(Math.max(clamped - 1, 0));
        } else if (event.key === "Enter" && event.target === inputRef.current) {
          event.preventDefault();
          choose(results[clamped]);
        }
      }}
      role="dialog"
    >
      <input
        aria-activedescendant={
          results[clamped] ? `model-search-${clamped}` : undefined
        }
        aria-controls="model-search-results"
        aria-label="Search models"
        className="model-search__input"
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        placeholder="Search models"
        ref={inputRef}
        type="search"
        value={query}
      />
      <ul
        aria-label="Models"
        className="model-search__list"
        id="model-search-results"
        role="listbox"
      >
        {results.flatMap((option, index) => {
          const section = sectionFor(option, favourites, suggested);
          const facts = modelFacts(option);
          const favouritable = canFavourite(option);
          const isFav = favouritable && favourites.has(option.value);
          const cleanLabel = option.label.replace(/ · this chat$/u, "");
          const rows = [];
          if (section !== lastSection) {
            rows.push(
              <li
                className="model-search__section"
                key={`section-${section}`}
                role="presentation"
              >
                {section}
              </li>,
            );
          }
          lastSection = section;
          rows.push(
            <li className="model-search__row" key={option.value} role="none">
              <button
                aria-selected={index === clamped}
                className="composer-popup__item"
                data-current={
                  option.value === selectedValue ? "true" : undefined
                }
                data-selected={index === clamped ? "true" : undefined}
                id={`model-search-${index}`}
                onClick={() => choose(option)}
                onMouseEnter={() => setActiveIndex(index)}
                role="option"
                type="button"
              >
                <span className="model-search__name">
                  <strong>{cleanLabel}</strong>
                  <span className="muted">
                    {facts.cost
                      ? `${facts.speed} · ${facts.cost}`
                      : facts.speed}
                  </span>
                </span>
                {facts.privacy ? (
                  <span
                    className="model-search__privacy"
                    data-local={option.local || undefined}
                  >
                    {facts.privacy}
                  </span>
                ) : null}
              </button>
              {favouritable ? (
                <button
                  aria-label={
                    isFav
                      ? `Remove ${cleanLabel} from favourites`
                      : `Favourite ${cleanLabel}`
                  }
                  aria-pressed={isFav}
                  className="model-search__fav"
                  data-favourite={isFav ? "true" : undefined}
                  onClick={(event) => {
                    event.stopPropagation();
                    toggleFavouriteModel(option.value);
                  }}
                  title={isFav ? "Remove from favourites" : "Pin to favourites"}
                  type="button"
                >
                  {isFav ? "★" : "☆"}
                </button>
              ) : null}
            </li>,
          );
          return rows;
        })}
        {results.length === 0 ? (
          <li className="model-search__empty muted" role="presentation">
            No models match “{query}”.
          </li>
        ) : null}
      </ul>
      {total > results.length ? (
        <p className="model-search__more muted">
          Showing {results.length} of {total}. Keep typing to narrow it down.
        </p>
      ) : null}
      <div className="model-search__pace">
        <span>How long to spend</span>
        <Choice
          label="How long to spend"
          onChange={setChatPace}
          options={[
            ["quick", "Quick"],
            ["normal", "Normal"],
            ["thorough", "Thorough"],
          ]}
          value={pace}
        />
      </div>
    </div>
  );
}
