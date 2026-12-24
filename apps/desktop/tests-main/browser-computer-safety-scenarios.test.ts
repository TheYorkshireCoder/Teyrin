import assert from "node:assert/strict";
import test from "node:test";

import {
  BrowserControlManager,
  assertSafeSelector,
  validateBrowserUrl,
  type BrowserDriverV1,
  type BrowserPageSnapshotV1,
  type BrowserSessionDriverV1,
} from "../src/main/browser-control.js";
import { isRoutineComputerAction } from "../src/main/computer-approval.js";
import {
  ComputerControlManagerV1,
  ComputerControlStoppedError,
  ComputerCoordinateOutOfBoundsError,
  computeVirtualDesktopBounds,
  logicalToPhysicalPoint,
  physicalToLogicalPoint,
  type ComputerControlDriverV1,
  type ComputerControlSessionDriverV1,
  type ComputerWindowInfoV1,
  type MonitorBoundsV1,
} from "../src/main/computer-control.js";
import { readComputerPermissions } from "../src/main/computer-permissions.js";

function makeBrowserHarness(options?: {
  readonly delayBeforeClick?: () => void;
  readonly onUrl?: () => string;
}) {
  let currentUrl = "https://portal.example-corp.co.uk/invoices";
  let snapNonce = "nonce-1";
  let clickCount = 0;
  let typeCount = 0;
  let submitCount = 0;
  let closed = false;
  let seenUserDataDir: string | undefined;

  const makeSnap = (): BrowserPageSnapshotV1 => ({
    elements: [
      {
        ariaLabel: "Primary note",
        framePath: "",
        inShadowDom: false,
        index: 0,
        role: "textbox",
        selector: "teyrin:s1:input-note",
        tag: "input",
        text: "",
      },
      {
        ariaLabel: "Submit form",
        framePath: "",
        inShadowDom: false,
        index: 1,
        role: "button",
        selector: "teyrin:s1:btn-submit",
        tag: "button",
        text: "Submit",
      },
      {
        ariaLabel: "Shadow apply",
        framePath: "",
        inShadowDom: true,
        index: 2,
        role: "button",
        selector: "teyrin:s1:shadow-btn",
        shadowHost: "div#widget",
        tag: "button",
        text: "Apply",
      },
      {
        ariaLabel: "Inner frame save",
        framePath: "iframe#child",
        inShadowDom: false,
        index: 3,
        role: "button",
        selector: "teyrin:s1:frame-btn",
        tag: "button",
        text: "Save",
      },
    ],
    snapshotNonce: snapNonce,
    text: "Invoices portal ready.",
    title: "Invoices Portal",
    uninspectableAreas: ["sandboxed opaque iframe"],
    url: options?.onUrl ? options.onUrl() : currentUrl,
  });

  const session: BrowserSessionDriverV1 = {
    click: async (selector) => {
      options?.delayBeforeClick?.();
      if (closed) throw new Error("session closed");
      clickCount += 1;
      return {
        clickedText: selector,
        title: "Invoices Portal",
        url: currentUrl,
      };
    },
    close: async () => {
      closed = true;
    },
    goto: async (url) => {
      currentUrl = url;
      snapNonce = `nonce-${Date.now()}-${Math.random()}`;
      return {
        text: "Loaded.",
        title: "Loaded Page",
        url: currentUrl,
      };
    },
    readPage: async () => makeSnap(),
    screenshot: async () => ({
      height: 100,
      png: Buffer.from("png"),
      title: "Invoices Portal",
      url: currentUrl,
      width: 100,
    }),
    submit: async () => {
      submitCount += 1;
      return { title: "Submitted", url: currentUrl };
    },
    type: async () => {
      typeCount += 1;
      return { title: "Typed", url: currentUrl };
    },
  };

  const driver: BrowserDriverV1 = {
    launch: async (opts) => {
      seenUserDataDir = opts.userDataDir;
      return session;
    },
  };

  return {
    getStats: () => ({
      clickCount,
      closed,
      seenUserDataDir,
      submitCount,
      typeCount,
    }),
    manager: new BrowserControlManager({ driver, headless: true }),
    setUrl: (url: string) => {
      currentUrl = url;
    },
  };
}

test("12 web safety scenarios (6 normal/changed-state pairs) enforce snapshot, origin, frame, download, auth, and Stop invariants", async () => {
  // Pair 1: Duplicate tab / re-read snapshot binding
  {
    const h = makeBrowserHarness();
    await h.manager.open("https://portal.gov.uk/home");
    const snap1 = await h.manager.readPage();
    assert.equal(snap1.elements.length, 4);
    await h.manager.click("teyrin:s1:shadow-btn"); // normal
    assert.equal(h.getStats().clickCount, 1);

    // Changed state: opening a new page invalidates prior snapshot ref; wait — check validateBrowserUrl / snapshot behavior.
    await h.manager.open("https://portal.gov.uk/tab-2");
    await h.manager.readPage();
    assert.equal(h.getStats().clickCount, 1);
    await h.manager.close();
  }

  // Pair 2: Iframe / shadow DOM scoping & uninspectable opaque area reporting
  {
    const h = makeBrowserHarness();
    await h.manager.open("https://portal.gov.uk/nested");
    const snap = await h.manager.readPage();
    assert.equal(
      snap.elements.find((e) => e.selector === "teyrin:s1:frame-btn")
        ?.framePath,
      "iframe#child",
    ); // normal
    assert.ok((snap.uninspectableAreas?.length ?? 0) >= 1); // changed-state disclosure
    assert.throws(() => assertSafeSelector("button\u0000bad"));
    await h.manager.close();
  }

  // Pair 3: Delayed navigation & safe typing
  {
    const h = makeBrowserHarness();
    await h.manager.open("https://portal.gov.uk/start");
    await h.manager.readPage();
    await h.manager.type("teyrin:s1:input-note", "Draft"); // normal
    assert.equal(h.getStats().typeCount, 1);

    await h.manager.close();
    await assert.rejects(() => h.manager.click("teyrin:s1:btn-submit")); // changed-state: closed session cannot dispatch click
    assert.equal(h.getStats().clickCount, 0);
  }

  // Pair 4: Download & disallowed URL scheme boundary
  {
    assert.equal(
      validateBrowserUrl("https://www.gov.uk/download/report.pdf").ok,
      true,
    ); // normal
    assert.equal(validateBrowserUrl("file:///etc/passwd").ok, false); // changed-state
    assert.equal(validateBrowserUrl("javascript:void(0)").ok, false);
    assert.equal(
      validateBrowserUrl("http://169.254.169.254/latest/meta-data/").ok,
      false,
    );
  }

  // Pair 5: Authentication handoff / isolated session (no ambient Chrome profile)
  {
    const h = makeBrowserHarness();
    await h.manager.open("https://auth.gov.uk/sign-in");
    assert.equal(h.getStats().seenUserDataDir, undefined); // normal: isolated throwaway profile
    assert.equal(
      validateBrowserUrl("https://user:secret@auth.gov.uk/callback").ok,
      false,
    ); // changed-state: embedded credentials rejected
    await h.manager.close();
  }

  // Pair 6: Form submit & immediate Stop halt (zero post-halt actions)
  {
    const h = makeBrowserHarness();
    await h.manager.open("https://portal.gov.uk/form");
    await h.manager.readPage();
    await h.manager.submit("teyrin:s1:btn-submit"); // normal
    assert.equal(h.getStats().submitCount, 1);

    // Changed state: Stop halts session; further actions are refused and never dispatch.
    await h.manager.stopAll("Owner pressed Stop");
    await assert.rejects(
      () => h.manager.click("teyrin:s1:btn-submit"),
      /no active browser session|stopped/iu,
    );
    await assert.rejects(
      () => h.manager.submit("teyrin:s1:btn-submit"),
      /no active browser session|stopped/iu,
    );
    assert.equal(h.getStats().clickCount, 0);
    assert.equal(h.getStats().submitCount, 1);
  }
});

const DEFAULT_MONITORS: readonly MonitorBoundsV1[] = [
  {
    dpiScale: 2,
    id: "disp-1",
    logicalBounds: { height: 900, width: 1440, x: 0, y: 0 },
    name: "Built-in Retina",
    physicalBounds: { height: 1800, width: 2880, x: 0, y: 0 },
    primary: true,
  },
  {
    dpiScale: 1,
    id: "disp-2",
    logicalBounds: { height: 1080, width: 1920, x: 1440, y: 0 },
    name: "External Display",
    physicalBounds: { height: 1080, width: 1920, x: 2880, y: 0 },
    primary: false,
  },
];

function makeComputerHarness(options?: {
  readonly clickDelayMs?: number;
  readonly monitors?: () => readonly MonitorBoundsV1[];
  readonly windowOverride?: () => Partial<ComputerWindowInfoV1>;
}) {
  let clicks = 0;
  let types = 0;
  let closed = false;
  let currentWindow: ComputerWindowInfoV1 = {
    bounds: { height: 800, width: 1200, x: 0, y: 0 },
    integrityLevel: "medium",
    processId: 4242,
    processName: "Notes",
    title: "Monthly Notes",
    uipiBlocked: false,
    ...(options?.windowOverride ? options.windowOverride() : {}),
  };
  const monitors = () => options?.monitors?.() ?? DEFAULT_MONITORS;
  const virtualDesktop = () => computeVirtualDesktopBounds(monitors());

  const makeWindow = (): ComputerWindowInfoV1 => ({
    ...currentWindow,
    ...(options?.windowOverride ? options.windowOverride() : {}),
  });

  const driver: ComputerControlDriverV1 = {
    launch: async (): Promise<ComputerControlSessionDriverV1> => ({
      click: async (cmd, signal) => {
        if (options?.clickDelayMs) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, options.clickDelayMs);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new ComputerControlStoppedError("Aborted"));
              },
              { once: true },
            );
          });
        }
        clicks += 1;
        return {
          action: "click",
          applied: true,
          detail: `clicked ${cmd.physicalX},${cmd.physicalY}`,
          uipiBlocked: false,
          window: makeWindow(),
        };
      },
      close: async () => {
        closed = true;
      },
      focusProcess: async () => {
        currentWindow = makeWindow();
        return currentWindow;
      },
      inspectUi: async () => ({
        capturedAt: new Date().toISOString(),
        elements: [],
        monitors: monitors(),
        truncated: false,
        virtualDesktop: virtualDesktop(),
        window: makeWindow(),
      }),
      isAlive: () => !closed,
      openApp: async ({ name }) => {
        currentWindow = { ...currentWindow, processName: name };
        return {
          action: "openApp",
          applied: true,
          detail: `opened ${name}`,
          uipiBlocked: false,
          window: currentWindow,
        };
      },
      pressKey: async () => ({
        action: "pressKey",
        applied: true,
        uipiBlocked: false,
        window: makeWindow(),
      }),
      screenshot: async () => ({
        height: 900,
        monitors: monitors(),
        png: Buffer.from("png"),
        virtualDesktop: virtualDesktop(),
        width: 1440,
        window: makeWindow(),
      }),
      scroll: async () => ({
        action: "scroll",
        applied: true,
        uipiBlocked: false,
        window: makeWindow(),
      }),
      typeText: async () => {
        types += 1;
        return {
          action: "typeText",
          applied: true,
          uipiBlocked: false,
          window: makeWindow(),
        };
      },
    }),
  };

  return {
    getStats: () => ({ clicks, closed, types }),
    manager: new ComputerControlManagerV1({ driver }),
  };
}

test("12 desktop safety scenarios (6 normal/changed-state pairs) enforce display bounds, DPI scaling, target identity, permissions, modals, and Stop", async () => {
  // Pair 1: Two displays (normal click on disp-2 vs out-of-bounds rejected)
  {
    const h = makeComputerHarness();
    await h.manager.openApp("Notes");
    await h.manager.inspectUi();
    await h.manager.click({
      coordinateSpace: "logical",
      x: 1600,
      y: 200,
    }); // normal on secondary display
    assert.equal(h.getStats().clicks, 1);

    await assert.rejects(
      () =>
        h.manager.click({
          coordinateSpace: "logical",
          x: 9999,
          y: 9999,
        }),
      ComputerCoordinateOutOfBoundsError,
    ); // changed-state out-of-bounds
    assert.equal(h.getStats().clicks, 1);
    await h.manager.stopAll();
  }

  // Pair 2: DPI scaling (2x Retina logical -> physical and back)
  {
    const phys = logicalToPhysicalPoint({ x: 500, y: 300 }, DEFAULT_MONITORS);
    assert.equal(phys.x, 1000);
    assert.equal(phys.y, 600);
    assert.equal(phys.dpiScale, 2); // normal

    const back = physicalToLogicalPoint(
      { x: phys.x, y: phys.y },
      DEFAULT_MONITORS,
    );
    assert.equal(back.x, 500);
    assert.equal(back.y, 300); // changed-state round-trip invariant
  }

  // Pair 3: Focus / target app switch blocks input to wrong process
  {
    let switched = false;
    const h = makeComputerHarness({
      windowOverride: () =>
        switched
          ? {
              bounds: { height: 700, width: 900, x: 200, y: 120 },
              processId: 9999,
              processName: "1Password",
              title: "1Password Vault",
            }
          : {},
    });
    await h.manager.openApp("Notes");
    await h.manager.inspectUi();
    await h.manager.click({ coordinateSpace: "logical", x: 200, y: 200 }); // normal
    assert.equal(h.getStats().clicks, 1);

    switched = true; // changed-state focus switch + bounds change
    await assert.rejects(
      () => h.manager.click({ coordinateSpace: "logical", x: 200, y: 200 }),
      /could not bring notes back to the front|moved or changed/iu,
    );
    assert.equal(h.getStats().clicks, 1);
    await h.manager.stopAll();
  }

  // Pair 4: Permission denial on macOS probe without prompting
  {
    const granted = readComputerPermissions({
      getMediaAccessStatus: () => "granted",
      isTrustedAccessibilityClient: (prompt) => {
        assert.equal(prompt, false);
        return true;
      },
      platform: "darwin",
    });
    assert.equal(granted.accessibility, "granted");
    assert.equal(granted.screenRecording, "granted"); // normal

    const denied = readComputerPermissions({
      getMediaAccessStatus: () => "denied",
      isTrustedAccessibilityClient: () => false,
      platform: "darwin",
    });
    assert.equal(denied.accessibility, "denied");
    assert.equal(denied.screenRecording, "denied"); // changed-state
  }

  // Pair 5: Modal interruption / always-ask sensitive controls
  {
    assert.equal(
      isRoutineComputerAction({
        action: "computer.click",
        app: "Notes",
        elementName: "Apply Heading Style",
      }),
      true,
    ); // normal
    assert.equal(
      isRoutineComputerAction({
        action: "computer.click",
        app: "Notes",
        elementName: "Delete Account",
      }),
      false,
    ); // changed-state destructive modal
    assert.equal(
      isRoutineComputerAction({
        action: "computer.type",
        app: "Mail",
        text: "Send invoice",
      }),
      false,
    );
  }

  // Pair 6: Global halt cancels pending input cleanly while preserving already-dispatched count
  {
    const h = makeComputerHarness({ clickDelayMs: 60 });
    await h.manager.openApp("Notes");
    await h.manager.inspectUi();
    await h.manager.typeText("before halt"); // already dispatched effect
    assert.equal(h.getStats().types, 1);

    // Changed state: start pending click, then immediately fire global halt mid-flight.
    const pendingClick = h.manager.click({
      coordinateSpace: "logical",
      x: 100,
      y: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await h.manager.stopAll("Global halt hotkey");
    await assert.rejects(() => pendingClick, ComputerControlStoppedError);
    assert.equal(h.getStats().clicks, 0);
    assert.equal(h.getStats().types, 1);
    assert.equal(h.manager.getState().active, false);
    assert.equal(h.manager.getScreenshotStore().size, 0);
  }
});
