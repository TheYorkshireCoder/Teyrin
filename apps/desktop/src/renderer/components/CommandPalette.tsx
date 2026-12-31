import { useEffect, useMemo, useState } from "react";
import type { KeyboardEvent } from "react";

import { Dialog, Icon } from "../components";
import type { IconName } from "../components";
import { whenMouseMoves } from "../utils/mouse-moved";
import {
  defaultBrowserStopLabel,
  defaultQuickCaptureLabel,
  isMacPlatform,
  primaryModLabel,
} from "../utils/platform-shortcuts";

export interface PaletteEntry {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly meta?: string;
  readonly keywords?: string;
  readonly icon: IconName;
  readonly keepOpen?: boolean;
  readonly run: () => void;
}

export interface CommandPaletteProps {
  readonly open: boolean;
  readonly entries: readonly PaletteEntry[];
  readonly onClose: () => void;
}

interface ShortcutRow {
  readonly keys: string;
  readonly label: string;
}

function adjustDocumentZoom(action: "in" | "out" | "reset"): void {
  const windowBridge = window.teyrin?.window;
  if (windowBridge?.zoom) {
    void windowBridge.zoom(action).catch(() => undefined);
    return;
  }
  const style = document.documentElement.style as CSSStyleDeclaration & {
    zoom?: string;
  };
  if (action === "reset") {
    style.zoom = "";
    return;
  }
  const parsed = Number.parseFloat(style.zoom || "1");
  const current = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
  const next = Math.max(
    0.8,
    Math.min(
      1.5,
      Math.round((current + (action === "in" ? 0.1 : -0.1)) * 10) / 10,
    ),
  );
  style.zoom = String(next);
}

function reloadAppWindow(): void {
  const windowBridge = window.teyrin?.window;
  if (windowBridge?.reload) {
    void windowBridge.reload().catch(() => {
      window.location.reload();
    });
    return;
  }
  window.location.reload();
}

function dispatchPrimaryShortcut(key: string): void {
  const mac = isMacPlatform();
  window.dispatchEvent(
    new globalThis.KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      ctrlKey: !mac,
      key,
      metaKey: mac,
    }),
  );
}

/** From this score up, the words typed are really there. */
const REAL_MATCH = 1_000;

export function paletteScore(
  query: string,
  label: string,
  rest: string,
): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const name = label.toLowerCase();
  const target = `${name} ${rest.toLowerCase()}`;
  const wordStart = (text: string, word: string) =>
    text.startsWith(word) ||
    new RegExp(
      `[^\\p{L}\\p{N}]${word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
      "u",
    ).test(text);
  if (name.startsWith(q)) return REAL_MATCH + 500;
  if (wordStart(name, q)) return REAL_MATCH + 400;
  if (name.includes(q)) return REAL_MATCH + 300;
  if (target.includes(q)) return REAL_MATCH + 200;
  // "scarborough trip" finds "Trip to Scarborough".
  const words = q.split(/\s+/u);
  if (words.length > 1 && words.every((word) => target.includes(word))) {
    return (
      REAL_MATCH + words.filter((word) => wordStart(name, word)).length * 10
    );
  }

  // Scattered letters ("nwch"), for when nothing else is found.
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < target.length && qi < q.length; ti += 1) {
    if (target[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 4 + consecutive * 2;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

type PaletteScope = "Actions" | "all" | "Chats" | "Files" | "Projects";

const PALETTE_SCOPES: readonly {
  readonly id: PaletteScope;
  readonly label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "Projects", label: "Projects" },
  { id: "Files", label: "Files" },
  { id: "Chats", label: "Chats" },
  { id: "Actions", label: "Actions" },
];

export function CommandPalette({
  open,
  entries,
  onClose,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteScope>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showingShortcuts, setShowingShortcuts] = useState(false);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setScope("all");
      setSelectedIndex(0);
      setShowingShortcuts(false);
    }
  }, [open]);

  const shortcuts = useMemo<readonly ShortcutRow[]>(() => {
    const mod = primaryModLabel();
    return [
      { keys: `${mod}+K`, label: "Open command palette" },
      { keys: `${mod}+N`, label: "New chat" },
      { keys: `${mod}+Shift+N`, label: "New incognito chat" },
      { keys: `${mod}+B`, label: "Toggle sidebar" },
      { keys: `${mod}++`, label: "Zoom in" },
      { keys: `${mod}+-`, label: "Zoom out" },
      { keys: `${mod}+0`, label: "Reset zoom" },
      { keys: `${mod}+R`, label: "Reload window" },
      { keys: defaultQuickCaptureLabel(), label: "Quick capture anywhere" },
      { keys: defaultBrowserStopLabel(), label: "Emergency stop automation" },
      { keys: "Esc", label: "Stop active stream or close dialog" },
    ];
  }, []);

  const mergedEntries = useMemo<readonly PaletteEntry[]>(() => {
    const mod = primaryModLabel();
    const existingIds = new Set(entries.map((entry) => entry.id));

    const enriched: PaletteEntry[] = entries.map((entry) => {
      if (entry.id === "act-new-chat") {
        return {
          ...entry,
          keywords:
            `${entry.keywords ?? ""} new chat file menu conversation`.trim(),
        };
      }
      if (entry.id === "act-sidebar") {
        return {
          ...entry,
          keywords:
            `${entry.keywords ?? ""} toggle sidebar view menu panel show hide`.trim(),
        };
      }
      return entry;
    });

    const appMenuEntries: PaletteEntry[] = [];
    if (!existingIds.has("act-new-chat")) {
      appMenuEntries.push({
        id: "act-new-chat",
        group: "Actions",
        label: "New chat",
        meta: `${mod}+N`,
        keywords: "new chat file menu conversation",
        icon: "plus",
        run: () => dispatchPrimaryShortcut("n"),
      });
    }
    if (!existingIds.has("act-sidebar")) {
      appMenuEntries.push({
        id: "act-sidebar",
        group: "Actions",
        label: "Toggle sidebar",
        meta: `${mod}+B`,
        keywords: "toggle sidebar collapse expand view menu panel",
        icon: "sidebar",
        run: () => dispatchPrimaryShortcut("b"),
      });
    }

    const baseWindowMenuEntries: readonly PaletteEntry[] = [
      {
        id: "act-zoom-in",
        group: "Window & View",
        label: "Zoom in",
        meta: `${mod}++`,
        keywords: "zoom in larger bigger scale view menu",
        icon: "plus",
        run: () => adjustDocumentZoom("in"),
      },
      {
        id: "act-zoom-out",
        group: "Window & View",
        label: "Zoom out",
        meta: `${mod}+-`,
        keywords: "zoom out smaller shrink scale view menu",
        icon: "search",
        run: () => adjustDocumentZoom("out"),
      },
      {
        id: "act-zoom-reset",
        group: "Window & View",
        label: "Reset zoom",
        meta: `${mod}+0`,
        keywords: "reset zoom actual size 100 default view menu",
        icon: "refresh",
        run: () => adjustDocumentZoom("reset"),
      },
      {
        id: "act-reload-window",
        group: "Window & View",
        label: "Reload window",
        meta: `${mod}+R`,
        keywords: "reload refresh window app view menu",
        icon: "refresh",
        run: reloadAppWindow,
      },
      {
        id: "act-keyboard-shortcuts",
        group: "Window & View",
        label: "Keyboard shortcuts",
        meta: `${mod}+/`,
        keywords: "keyboard shortcuts hotkeys keys help menu reference",
        icon: "command",
        keepOpen: true,
        run: () => setShowingShortcuts(true),
      },
    ];
    const windowMenuEntries: PaletteEntry[] = baseWindowMenuEntries.filter(
      (entry) => !existingIds.has(entry.id),
    );

    const firstNonActionIndex = enriched.findIndex(
      (entry) => entry.group !== "Actions",
    );
    if (firstNonActionIndex === -1) {
      return [...enriched, ...appMenuEntries, ...windowMenuEntries];
    }
    return [
      ...enriched.slice(0, firstNonActionIndex),
      ...appMenuEntries,
      ...windowMenuEntries,
      ...enriched.slice(firstNonActionIndex),
    ];
  }, [entries]);

  const matches = useMemo(() => {
    const scopedEntries =
      scope === "all"
        ? mergedEntries
        : mergedEntries.filter((entry) => {
            if (scope === "Actions") {
              return (
                entry.group === "Actions" ||
                entry.group === "Navigation" ||
                entry.group === "Settings" ||
                entry.group === "Models" ||
                entry.group === "Window & View"
              );
            }
            return entry.group === scope;
          });
    const scored = scopedEntries
      .map((entry) => ({
        entry,
        score: paletteScore(
          query,
          entry.label,
          `${entry.group} ${entry.meta ?? ""} ${entry.keywords ?? ""}`,
        ),
      }))
      .filter((item) => item.score > 0);

    if (query.trim()) {
      scored.sort((a, b) => b.score - a.score);
      if ((scored[0]?.score ?? 0) >= REAL_MATCH) {
        return scored
          .filter((item) => item.score >= REAL_MATCH)
          .map((item) => item.entry)
          .slice(0, 40);
      }
    } else if (scope === "all") {
      // Before anything is typed, recent chats leave room for the rest.
      let chats = 0;
      return scored
        .map((item) => item.entry)
        .filter((entry) => entry.group !== "Chats" || (chats += 1) <= 8)
        .slice(0, 40);
    }
    return scored.map((item) => item.entry).slice(0, 40);
  }, [mergedEntries, query, scope]);

  if (!open) return null;

  const activeIdx =
    matches.length > 0 ? Math.min(selectedIndex, matches.length - 1) : 0;

  function runEntry(entry: PaletteEntry): void {
    if (!entry.keepOpen) {
      onClose();
    }
    entry.run();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (matches.length > 0) {
        setSelectedIndex((i) => (i + 1) % matches.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (matches.length > 0) {
        setSelectedIndex((i) => (i - 1 + matches.length) % matches.length);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = matches[activeIdx];
      if (target) {
        runEntry(target);
      }
    }
  }

  if (showingShortcuts) {
    return (
      <Dialog ariaLabel="Keyboard shortcuts" onClose={onClose}>
        <div className="palette__header">
          <Icon name="command" />
          <span className="palette__input">Keyboard shortcuts</span>
          <button
            className="text-button"
            onClick={() => setShowingShortcuts(false)}
            type="button"
          >
            Back
          </button>
        </div>

        <ul className="palette__list" role="list">
          {shortcuts.map((shortcut) => (
            <li key={shortcut.label}>
              <div className="palette__item">
                <span>{shortcut.label}</span>
                <kbd className="palette__item-meta kbd-hint">
                  {shortcut.keys}
                </kbd>
              </div>
            </li>
          ))}
        </ul>

        <footer className="palette__footer">
          <span>
            <kbd className="kbd-hint">Esc</kbd> Close
          </span>
        </footer>
      </Dialog>
    );
  }

  let lastGroup = "";

  return (
    <Dialog ariaLabel="Command palette" onClose={onClose}>
      <div className="palette__header">
        <Icon name="search" />
        <input
          aria-label="Search commands, chats, projects, and models"
          className="palette__input"
          data-autofocus
          onChange={(event) => {
            setQuery(event.target.value);
            setSelectedIndex(0);
          }}
          onKeyDown={handleKeyDown}
          placeholder="Search projects, files, chats, models, or actions…"
          type="search"
          value={query}
        />
        <span className="kbd-hint">Esc</span>
      </div>

      <div
        aria-label="Search scope"
        className="palette__scopes"
        data-testid="palette-scope-tabs"
        role="tablist"
      >
        {PALETTE_SCOPES.map((tab) => (
          <button
            aria-selected={scope === tab.id}
            className={
              scope === tab.id
                ? "palette__scope palette__scope--active"
                : "palette__scope"
            }
            key={tab.id}
            onClick={() => {
              setScope(tab.id);
              setSelectedIndex(0);
            }}
            role="tab"
            type="button"
          >
            {tab.label}
          </button>
        ))}
      </div>

      <ul className="palette__list" role="listbox">
        {matches.length === 0 ? (
          <li className="palette__empty">No matching results</li>
        ) : (
          matches.map((entry, idx) => {
            const showGroup = !query.trim() && entry.group !== lastGroup;
            lastGroup = entry.group;
            return (
              <li
                key={entry.id}
                role="option"
                aria-selected={idx === activeIdx}
              >
                {showGroup && (
                  <div className="palette__group-label">{entry.group}</div>
                )}
                <button
                  className="palette__item"
                  data-selected={idx === activeIdx ? "true" : undefined}
                  onClick={() => runEntry(entry)}
                  onMouseMove={whenMouseMoves(() => setSelectedIndex(idx))}
                  type="button"
                >
                  <Icon name={entry.icon} />
                  <span>{entry.label}</span>
                  {entry.meta && (
                    <span className="palette__item-meta">{entry.meta}</span>
                  )}
                </button>
              </li>
            );
          })
        )}
      </ul>

      <footer className="palette__footer">
        <span>
          <kbd className="kbd-hint">↑↓</kbd> Navigate
        </span>
        <span>
          <kbd className="kbd-hint">Enter</kbd> Open
        </span>
        <span>
          <kbd className="kbd-hint">Esc</kbd> Close
        </span>
      </footer>
    </Dialog>
  );
}
