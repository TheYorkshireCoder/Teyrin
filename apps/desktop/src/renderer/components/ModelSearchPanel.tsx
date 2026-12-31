import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import type { ModelOption } from "../types/app";
import { setChatPace, useChatPace } from "../services/chat-pace";
import {
  setOpenGroups,
  toggleFavouriteModel,
  useFavouriteModels,
  useOpenGroups,
} from "../services/favourite-models";
import { modelFacts } from "../types/model-facts";
import { whenMouseMoves } from "../utils/mouse-moved";
import { Choice } from "./Choice";
import { Icon } from "../components";

/** Hundreds of models from one service are shown a page at a time. */
const FIRST_FROM_PROVIDER = 40;

/** Every model that costs nothing, wherever it comes from. */
const FREE_GROUP = "Free";

const TOP_SECTIONS = [
  "Let Teyrin choose",
  "Favourites",
  "Recommended",
  "Or set the balance for this chat",
] as const;

type Row =
  | { readonly kind: "section"; readonly name: string }
  | {
      readonly kind: "option";
      readonly option: ModelOption;
      readonly section: string;
    }
  | {
      readonly count: number;
      readonly kind: "provider";
      readonly name: string;
      readonly open: boolean;
    }
  | { readonly count: number; readonly kind: "more"; readonly name: string };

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

/**
 * The model picker: Auto, favourites and a short recommended list first. Each
 * service's models are below under its name, closed until opened, and all of
 * them are a few letters away.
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
  const openGroups = useOpenGroups();
  const [shownInFull, setShownInFull] = useState<ReadonlySet<string>>(
    new Set(),
  );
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
      ?.querySelector('[data-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const { rows, total } = useMemo(() => {
    const terms = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const searching = terms.length > 0;
    const suggested = new Set(
      searching ? [] : recommended.map(({ value }) => value),
    );
    const top: Record<(typeof TOP_SECTIONS)[number], ModelOption[]> = {
      "Let Teyrin choose": [],
      Favourites: [],
      Recommended: [],
      "Or set the balance for this chat": [],
    };
    const providers = new Map<string, ModelOption[]>();
    const matched = options.filter((option) => matchesQuery(option, terms));
    for (const option of matched) {
      if (option.value === "auto") {
        top["Let Teyrin choose"].push(option);
        continue;
      }
      if (!option.group) {
        top["Or set the balance for this chat"].push(option);
        continue;
      }
      const favourite = favourites.has(option.value);
      if (favourite) top.Favourites.push(option);
      else if (suggested.has(option.value)) top.Recommended.push(option);
      // Those are shortcuts: a service still lists everything it offers. A
      // search shows each match once.
      if (searching && favourite) continue;
      const models = providers.get(option.group) ?? [];
      models.push(option);
      providers.set(option.group, models);
    }
    const built: Row[] = [];
    for (const name of TOP_SECTIONS) {
      if (top[name].length === 0) continue;
      built.push({ kind: "section", name });
      for (const option of top[name]) {
        built.push({ kind: "option", option, section: name });
      }
    }
    // Subscriptions, then this computer, then services paid by use.
    const order = ([model]: readonly ModelOption[]) =>
      model?.subscription ? 0 : model?.local ? 1 : 2;
    const grouped = [...providers].sort(
      ([, left], [, right]) => order(left) - order(right),
    );
    // Free models are a shortcut too, so a search leaves them to their service.
    const free = searching ? [] : matched.filter((option) => option.free);
    if (free.length > 0) grouped.unshift([FREE_GROUP, free]);
    for (const [name, models] of grouped) {
      // Finding a model is the point of a search, so nothing stays hidden.
      if (searching) built.push({ kind: "section", name });
      else {
        const open = openGroups.has(name);
        built.push({ count: models.length, kind: "provider", name, open });
        if (!open) continue;
      }
      const shown = shownInFull.has(name)
        ? models
        : models.slice(0, FIRST_FROM_PROVIDER);
      for (const option of shown) {
        built.push({ kind: "option", option, section: name });
      }
      if (shown.length < models.length) {
        built.push({
          count: models.length - shown.length,
          kind: "more",
          name,
        });
      }
    }
    return { rows: built, total: matched.length };
  }, [favourites, openGroups, options, query, recommended, shownInFull]);

  /** The nearest row that can be chosen; headings are skipped. */
  const step = (from: number, by: 1 | -1): number => {
    for (let index = from; rows[index]; index += by) {
      if (rows[index]!.kind !== "section") return index;
    }
    return by === 1 ? step(rows.length - 1, -1) : from < 0 ? step(0, 1) : from;
  };
  const clamped = rows.length > 0 ? step(Math.max(0, activeIndex), 1) : 0;

  function choose(option: ModelOption | undefined) {
    if (!option) return;
    onSelect(option.value);
    onClose();
  }

  function toggle(name: string) {
    setOpenGroups(
      openGroups.has(name)
        ? [...openGroups].filter((entry) => entry !== name)
        : [...openGroups, name],
    );
  }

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
          setActiveIndex(step(clamped + 1, 1));
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          setActiveIndex(step(clamped - 1, -1));
        } else if (event.key === "Enter" && event.target === inputRef.current) {
          event.preventDefault();
          const row = rows[clamped];
          if (row?.kind === "option") choose(row.option);
          else if (row?.kind === "provider") toggle(row.name);
          else if (row?.kind === "more") {
            setShownInFull((current) => new Set([...current, row.name]));
          }
        }
      }}
      role="dialog"
    >
      <input
        aria-activedescendant={
          rows[clamped] ? `model-search-${clamped}` : undefined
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
        {rows.map((row, index) => {
          const active = index === clamped;
          if (row.kind === "section") {
            return (
              <li
                className="model-search__section"
                key={`section-${row.name}`}
                role="presentation"
              >
                {row.name}
              </li>
            );
          }
          if (row.kind === "provider") {
            return (
              <li key={`provider-${row.name}`} role="presentation">
                <button
                  aria-expanded={row.open}
                  className="model-search__provider"
                  data-selected={active ? "true" : undefined}
                  id={`model-search-${index}`}
                  onClick={() => toggle(row.name)}
                  onMouseMove={whenMouseMoves(() => setActiveIndex(index))}
                  type="button"
                >
                  <Icon name="chevron" />
                  <span>{row.name}</span>
                  <span className="muted">
                    {row.count} {row.count === 1 ? "model" : "models"}
                  </span>
                </button>
                {row.open && row.name === FREE_GROUP ? (
                  <p className="model-search__note muted">
                    No charge, but there are daily limits. The companies behind
                    OpenRouter’s free models may keep or train on what you type,
                    so avoid anything private.
                  </p>
                ) : null}
              </li>
            );
          }
          if (row.kind === "more") {
            return (
              <li key={`more-${row.name}`} role="presentation">
                <button
                  className="model-search__more"
                  data-selected={active ? "true" : undefined}
                  id={`model-search-${index}`}
                  onClick={() =>
                    setShownInFull((current) => new Set([...current, row.name]))
                  }
                  onMouseMove={whenMouseMoves(() => setActiveIndex(index))}
                  type="button"
                >
                  Show {row.count} more from {row.name}
                </button>
              </li>
            );
          }
          const { option } = row;
          const facts = modelFacts(option);
          const favouritable = canFavourite(option);
          const isFav = favouritable && favourites.has(option.value);
          const cleanLabel = option.label.replace(/ · this chat$/u, "");
          return (
            <li
              className="model-search__row"
              key={`${row.section}-${option.value}`}
              role="none"
            >
              <button
                aria-selected={active}
                className="composer-popup__item"
                data-current={
                  option.value === selectedValue ? "true" : undefined
                }
                data-selected={active ? "true" : undefined}
                id={`model-search-${index}`}
                onClick={() => choose(option)}
                onMouseMove={whenMouseMoves(() => setActiveIndex(index))}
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
                    // Its row moves, which would leave the keyboard nowhere.
                    inputRef.current?.focus();
                  }}
                  title={isFav ? "Remove from favourites" : "Add to favourites"}
                  type="button"
                >
                  {isFav ? "★" : "☆"}
                </button>
              ) : null}
            </li>
          );
        })}
        {total === 0 ? (
          <li className="model-search__empty muted" role="presentation">
            No models match “{query}”.
          </li>
        ) : null}
      </ul>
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
