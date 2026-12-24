import {
  type FormEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "../components";
import { errorMessage } from "../types/app";

const EMPTY: BrowserPaneStateView = {
  canGoBack: false,
  canGoForward: false,
  controlled: false,
  tabs: [],
};

/**
 * Keeps the real page sitting exactly over its place in the panel. The page is
 * drawn by the system above everything else here, so whenever a menu or dialog
 * overlaps the space, or the panel is hidden, the page is moved out of the way.
 */
function usePagePlacement(
  stage: RefObject<HTMLDivElement | null>,
  showing: boolean,
): void {
  useEffect(() => {
    const setBounds = window.teyrin?.browserPane?.setBounds;
    const element = stage.current;
    if (!setBounds || !element || !showing) return;
    let last = "";
    const place = () => {
      const box = element.getBoundingClientRect();
      const seen = box.width > 40 && box.height > 40;
      const uncovered =
        seen &&
        [0.02, 0.25, 0.5, 0.75, 0.98].every((across) =>
          [0.02, 0.5, 0.98].every((down) => {
            const hit = document.elementFromPoint(
              box.left + box.width * across,
              box.top + box.height * down,
            );
            return hit !== null && element.contains(hit);
          }),
        );
      const next = uncovered
        ? { height: box.height, width: box.width, x: box.left, y: box.top }
        : null;
      const key = JSON.stringify(next);
      if (key === last) return;
      last = key;
      void setBounds(next).catch(() => undefined);
    };
    place();
    const sized = new ResizeObserver(place);
    sized.observe(element);
    const timer = window.setInterval(place, 80);
    return () => {
      sized.disconnect();
      window.clearInterval(timer);
      void setBounds(null).catch(() => undefined);
    };
  }, [showing, stage]);
}

/** The browser inside Teyrin: the owner's to use, and Teyrin's when asked. */
export function BrowserPane({
  onAddReference,
}: {
  readonly onAddReference?:
    ((location: string, note: string) => void) | undefined;
}) {
  const browser = window.teyrin?.browserPane;
  const [state, setState] = useState(EMPTY);
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [picking, setPicking] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    void browser
      ?.getState()
      .then((next) => {
        if (mounted.current) setState(next);
      })
      .catch(() => undefined);
    const stop = browser?.onChanged(setState);
    return () => {
      mounted.current = false;
      stop?.();
    };
  }, [browser]);

  const tab = state.tabs.find((entry) => entry.active);
  const hasPage = Boolean(tab?.url && tab.url !== "about:blank");
  const shownProblem = problem || state.problem;
  usePagePlacement(stage, hasPage && !shownProblem);

  async function act(action: BrowserPaneActionView): Promise<void> {
    if (!browser) return;
    setProblem("");
    try {
      const next = await browser.act(action);
      if (mounted.current) setState(next);
    } catch (failure) {
      if (mounted.current) {
        setProblem(errorMessage(failure, "That did not work."));
      }
    }
  }

  function go(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const url = (typed ?? "").trim();
    if (!url) return;
    setTyped(null);
    void act({ kind: "navigate", url });
  }

  async function pickElement(): Promise<void> {
    if (!browser || picking) return;
    setPicking(true);
    try {
      const selector = await browser.pickElement();
      if (selector && mounted.current) {
        onAddReference?.(selector, `On ${tab?.url ?? "the open page"}.`);
      }
    } catch (failure) {
      if (mounted.current) {
        setProblem(errorMessage(failure, "Could not select an element."));
      }
    } finally {
      if (mounted.current) setPicking(false);
    }
  }

  if (!browser) {
    return <p className="muted">The browser is part of the desktop app.</p>;
  }

  return (
    <div className="browser-pane" data-controlled={state.controlled}>
      {state.tabs.length > 1 && (
        <div className="browser-pane__tabs">
          {state.tabs.map((entry) => {
            const name = entry.title || entry.url || "New tab";
            return (
              <div
                className="browser-pane__tab"
                data-active={entry.active}
                key={entry.id}
              >
                <button
                  aria-current={entry.active ? "page" : undefined}
                  className="browser-pane__tab-name"
                  onClick={() =>
                    void act({ kind: "select_tab", tab: entry.id })
                  }
                  title={name}
                  type="button"
                >
                  {name}
                </button>
                <button
                  aria-label={`Close ${name}`}
                  className="browser-pane__tab-close"
                  onClick={() => void act({ kind: "close_tab", tab: entry.id })}
                  type="button"
                >
                  <Icon name="close" />
                </button>
              </div>
            );
          })}
        </div>
      )}
      <form className="browser-pane__bar" onSubmit={go}>
        <button
          aria-label="Back"
          className="icon-button browser-pane__back"
          disabled={!state.canGoBack}
          onClick={() => void act({ kind: "back" })}
          type="button"
        >
          <Icon name="arrow" />
        </button>
        <button
          aria-label="Forward"
          className="icon-button"
          disabled={!state.canGoForward}
          onClick={() => void act({ kind: "forward" })}
          type="button"
        >
          <Icon name="arrow" />
        </button>
        <button
          aria-label={tab?.loading ? "Stop loading" : "Reload"}
          className="icon-button"
          disabled={!hasPage}
          onClick={() => void act({ kind: tab?.loading ? "stop" : "reload" })}
          type="button"
        >
          <Icon name={tab?.loading ? "close" : "refresh"} />
        </button>
        <input
          aria-label="Web address"
          autoCapitalize="off"
          autoComplete="off"
          className="browser-pane__address"
          onBlur={() => setTyped(null)}
          onChange={(event) => setTyped(event.target.value)}
          onFocus={(event) => {
            setTyped(hasPage ? (tab?.url ?? "") : "");
            const field = event.currentTarget;
            requestAnimationFrame(() => field.select());
          }}
          placeholder="Enter an address, or localhost:3000"
          spellCheck={false}
          type="text"
          value={typed ?? (hasPage ? (tab?.url ?? "") : "")}
        />
        {hasPage && onAddReference && (
          <button
            aria-label={
              picking ? "Click an element on the page" : "Pick element for chat"
            }
            aria-pressed={picking}
            className="icon-button"
            disabled={picking || state.controlled}
            onClick={() => void pickElement()}
            title="Pick an element to talk about"
            type="button"
          >
            <Icon name="edit" />
          </button>
        )}
        <button
          aria-label="New tab"
          className="icon-button"
          onClick={() => void act({ kind: "new_tab" })}
          type="button"
        >
          <Icon name="plus" />
        </button>
      </form>
      {state.controlled && (
        <p className="browser-pane__driving" role="status">
          Teyrin is using this page. You can watch, or press Stop to take over.
        </p>
      )}
      <div className="browser-pane__stage" ref={stage}>
        {shownProblem ? (
          <p className="browser-pane__note" role="alert">
            {shownProblem}
          </p>
        ) : (
          !hasPage && (
            <p className="browser-pane__note">
              Open a site or your local app here. Teyrin uses the same browser
              when a task needs the web, so anything you sign in to stays signed
              in for it.
            </p>
          )
        )}
      </div>
    </div>
  );
}
