import { useEffect, useRef } from "react";
import type { PropsWithChildren } from "react";

export type IconName =
  | "arrow"
  | "arrow-down"
  | "attach"
  | "book"
  | "check"
  | "chevron"
  | "clock"
  | "close"
  | "code"
  | "command"
  | "copy"
  | "edit"
  | "eye"
  | "file"
  | "folder"
  | "home"
  | "incognito"
  | "lock"
  | "memory"
  | "mic"
  | "message"
  | "more"
  | "panel"
  | "phone"
  | "pin"
  | "play"
  | "plug"
  | "plus"
  | "refresh"
  | "search"
  | "send"
  | "settings"
  | "share"
  | "shield"
  | "sidebar"
  | "spark"
  | "stop"
  | "theme"
  | "trash"
  | "warning"
  | "workspace";

export function Icon({
  name,
  className,
}: {
  readonly name: IconName;
  readonly className?: string;
}) {
  const paths: Record<IconName, readonly string[]> = {
    arrow: ["M5 12h14", "m13 6 6 6-6 6"],
    "arrow-down": ["M12 5v14", "m6 13 6 6 6-6"],
    attach: [
      "m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
    ],
    book: [
      "M4 19.5A2.5 2.5 0 0 1 6.5 17H20",
      "M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z",
    ],
    check: ["M20 6 9 17l-5-5"],
    chevron: ["m8 10 4 4 4-4"],
    clock: ["M12 7v5l3 2", "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"],
    close: ["m6 6 12 12", "M18 6 6 18"],
    code: ["m8 7-5 5 5 5", "m16 7 5 5-5 5", "m14 4-4 16"],
    command: [
      "M9 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9 15a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm12 0a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6",
    ],
    copy: [
      "M9 9h10v10H9z",
      "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
    ],
    edit: [
      "M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
      "M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5Z",
    ],
    eye: [
      "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z",
      "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
    ],
    file: [
      "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z",
      "M14 2v6h6",
    ],
    folder: ["M3 6.5h7l2 2h9v9.5A2 2 0 0 1 19 20H5a2 2 0 0 1-2-2Z"],
    home: ["m3 10 9-7 9 7v9a2 2 0 0 1-2 2h-4v-6H9v6H5a2 2 0 0 1-2-2Z"],
    incognito: [
      "M4 11h16",
      "M7 11l1.5-6h7L17 11",
      "M7 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
      "M17 18a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z",
      "M9.5 15.5h5",
    ],
    lock: ["M6 11h12v9H6z", "M8.5 11V8a3.5 3.5 0 0 1 7 0v3"],
    memory: [
      "M8 3v3M16 3v3M8 18v3M16 18v3M3 8h3M18 8h3M3 16h3M18 16h3",
      "M7 7h10v10H7z",
      "M10 10h4v4h-4z",
    ],
    message: [
      "M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-5 3v-3.8A2.5 2.5 0 0 1 4 13.5Z",
    ],
    mic: [
      "M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z",
      "M5 11a7 7 0 0 0 14 0",
      "M12 18v3",
    ],
    more: ["M5 12h.01M12 12h.01M19 12h.01"],
    panel: ["M3 5h18v14H3z", "M15 5v14"],
    phone: [
      "M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z",
      "M11 18h2",
    ],
    pin: ["M12 17v5", "M9 3h6l-1 7 3 3H7l3-3-1-7Z"],
    play: ["m7 4 12 8-12 8V4Z"],
    plug: ["M8 3v6M16 3v6M6 9h12v2a6 6 0 0 1-6 6v4", "M9 21h6"],
    plus: ["M12 5v14", "M5 12h14"],
    refresh: ["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"],
    search: ["m21 21-4.3-4.3", "M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"],
    send: ["M12 19V5", "m5 12 7-7 7 7"],
    settings: [
      "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
      "M4.9 6.5 6.6 4.8l2 1 1.8-.7.4-2.1h2.4l.4 2.1 1.8.7 2-1 1.7 1.7-1 2 .7 1.8 2.1.4v2.4l-2.1.4-.7 1.8 1 2-1.7 1.7-2-1-1.8.7-.4 2.1h-2.4l-.4-2.1-1.8-.7-2 1-1.7-1.7 1-2-.7-1.8-2.1-.4V10l2.1-.4Z",
    ],
    share: [
      "M18 5a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
      "M6 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
      "M18 19a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
      "m8.6 13.5 6.8-4",
      "m8.6 16.5 6.8 4",
    ],
    shield: ["M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z"],
    sidebar: ["M3 5h18v14H3z", "M9 5v14"],
    spark: ["m12 3 1.6 5.4L19 10l-5.4 1.6L12 17l-1.6-5.4L5 10l5.4-1.6Z"],
    stop: ["M6 6h12v12H6z"],
    theme: [
      "M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4",
      "M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z",
    ],
    trash: [
      "M3 6h18",
      "M8 6V4h8v2",
      "M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14",
    ],
    warning: [
      "M12 9v4",
      "M12 17h.01",
      "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
    ],
    workspace: ["M4 5h16v15H4z", "M4 10h16", "M9 5v15"],
  };

  return (
    <svg
      aria-hidden="true"
      className={className ? `app-icon ${className}` : "app-icon"}
      fill="none"
      viewBox="0 0 24 24"
    >
      {paths[name].map((path) => (
        <path
          d={path}
          key={path}
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          // Three dots drawn as lightly as an outline all but disappear.
          strokeWidth={name === "more" ? "2.6" : "1.7"}
        />
      ))}
    </svg>
  );
}

interface DialogProps extends PropsWithChildren {
  readonly ariaLabel: string;
  readonly className?: string;
  readonly onClose: () => void;
}

export function Dialog({
  ariaLabel,
  children,
  className = "",
  onClose,
}: DialogProps) {
  const panelRef = useRef<HTMLElement>(null);
  // Held in a ref so a parent redrawing never moves the focus back.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    const activePanel: HTMLElement = panel;
    const focusable = () =>
      [
        ...activePanel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
        ),
      ].filter((element) => element.checkVisibility());
    const initial =
      activePanel.querySelector<HTMLElement>("[data-autofocus]") ??
      focusable()[0] ??
      activePanel;
    initial.focus();

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const elements = focusable();
      if (elements.length === 0) {
        event.preventDefault();
        activePanel.focus();
        return;
      }
      const first = elements[0];
      const last = elements[elements.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      returnFocusRef.current?.focus();
    };
  }, []);

  return (
    <div
      aria-label={ariaLabel}
      aria-modal="true"
      className="dialog-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      role="dialog"
    >
      <section
        className={`dialog-panel ${className}`}
        ref={panelRef}
        tabIndex={-1}
      >
        {children}
      </section>
    </div>
  );
}
