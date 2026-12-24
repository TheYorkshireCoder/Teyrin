import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import "../styles/pages.css";

import { Icon, type IconName } from "../components";

export interface MenuItem {
  readonly danger?: boolean;
  readonly disabled?: boolean;
  readonly hint?: string;
  readonly icon?: IconName;
  readonly label: string;
  readonly onSelect: () => void;
}

/** The "⋯" button and its list of actions, the same on every page. */
export function Menu({
  className = "",
  disabled = false,
  icon = "more",
  items,
  label,
}: {
  readonly className?: string;
  readonly disabled?: boolean;
  readonly icon?: IconName;
  readonly items: readonly MenuItem[];
  /** What the button is for, such as "More actions for Booking site". */
  readonly label: string;
}) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    listRef.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus();
    function handlePointerDown(event: MouseEvent) {
      if (
        event.target instanceof Node &&
        !wrapRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    }
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!open) return;
    if (event.key === "Escape" || event.key === "Tab") {
      event.stopPropagation();
      if (event.key === "Escape") event.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const buttons = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>(
        "button:not(:disabled)",
      ) ?? []),
    ];
    if (buttons.length === 0) return;
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (at + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) %
            buttons.length;
    buttons[next]?.focus();
  }

  return (
    <div
      className={`menu ${className}`.trim()}
      data-open={open || undefined}
      onKeyDown={handleKeyDown}
      ref={wrapRef}
    >
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={label}
        className="icon-button"
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        ref={triggerRef}
        title={label}
        type="button"
      >
        <Icon name={icon} />
      </button>
      {open && (
        <div
          aria-label={label}
          className="menu__list"
          ref={listRef}
          role="menu"
        >
          {items.map((item) => (
            <button
              className={
                item.danger ? "menu__item menu__item--danger" : "menu__item"
              }
              disabled={item.disabled}
              key={item.label}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
                item.onSelect();
              }}
              role="menuitem"
              type="button"
            >
              {item.icon && <Icon name={item.icon} />}
              <span>
                {item.label}
                {item.hint && <small>{item.hint}</small>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
