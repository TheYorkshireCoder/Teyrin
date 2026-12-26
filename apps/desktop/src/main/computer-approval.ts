/**
 * Which computer-control actions may run without an approval card (M10).
 *
 * Off by default. When the owner switches on "Approve routine actions
 * automatically" in Settings, opening an everyday app and clicking, typing,
 * pressing keys and scrolling in it run straight away, still recorded in the
 * action log. Everything that can send, post, buy, delete or change settings
 * keeps its card (Rule 3):
 *
 * - apps that send messages or mail, browsers (web forms, purchases), system
 *   and security settings, password managers, file managers and shells;
 * - key presses that send, submit, quit, close or delete;
 * - clicks on controls named like Send, Delete, Buy or Sign out;
 * - any action whose app could not be identified, which on Windows includes
 *   apps shown by ApplicationFrameHost: Settings is one of them.
 *
 * The app is the process name the operating system reports, never a window
 * title, which a web page or document can set. Deny rules and Stop still win.
 */

export interface ComputerControlSettingsV1 {
  /** Offer computer control in chats at all. */
  readonly enabled: boolean;
  /** Run routine actions in everyday apps without a card. */
  readonly autoApproveRoutine: boolean;
}

export const DEFAULT_COMPUTER_CONTROL_SETTINGS: ComputerControlSettingsV1 = {
  enabled: true,
  autoApproveRoutine: false,
};

/** Apps whose actions always need a card, matched against the app name. */
const ALWAYS_ASK_APP_RE =
  /\b(?:mail|outlook|thunderbird|spark|airmail|messages|imessage|slack|teams|discord|whatsapp|telegram|signal|facetime|zoom|skype|webex|wechat|messenger|safari|chrome|chromium|firefox|edge|msedge|brave|arc|opera|vivaldi|orion|duckduckgo|tor browser|system settings|system preferences|settings|control panel|systempreferences|keychain|passwords?|1password|bitwarden|lastpass|dashlane|keeper|enpass|app store|wallet|finder|file explorer|explorer|terminal|iterm2?|warp|powershell|pwsh|cmd|windows terminal|conhost|wt|console|activity monitor|task manager|disk utility|installer|migration assistant|script editor|automator|shortcuts|teyrin|electron|betterbird|evolution|geary|kmail|kontact|nheko|element|fractal|librewolf|epiphany|gnome web|falkon|konqueror|zen|gnome-control-center|systemsettings|applicationframehost|software|discover|synaptic|pamac|seahorse|kwallet\w*|keepass\w*|secrets|files|nautilus|dolphin|nemo|thunar|caja|pcmanfm\w*|gparted|disks|diskutility|gnome-disks|gnome-tweaks|tweaks|extensions)\b/iu;

/** Keys that send, submit, quit, close or delete. */
const ALWAYS_ASK_KEY_RE =
  /(?:^|\+)(?:cmd|command|meta|win|super|ctrl|control)\+(?:shift\+|alt\+|option\+)*(?:return|enter|q|w|delete|backspace|d)$|(?:^|\+)alt\+f4$|(?:^|\+)(?:shift\+)?(?:cmd|command|meta|ctrl|control)\+(?:shift\+)?(?:delete|backspace)$/iu;

/** Controls whose name says they send, delete, pay or sign out. */
const ALWAYS_ASK_CONTROL_RE =
  /\b(?:send|submit|post|publish|share|reply|forward|delete|remove|erase|empty|trash|discard|uninstall|buy|purchase|pay|checkout|order|subscribe|confirm|approve|accept|agree|transfer|sign ?out|log ?out|sign ?in|log ?in|reset|format)\b/iu;

/** Normalise an app or process name for matching ("Notes.app" -> "notes"). */
function normaliseAppName(app: string): string {
  return app
    .trim()
    .replace(/\.(?:app|exe)$/iu, "")
    .toLowerCase();
}

export function isAlwaysAskApp(app: string): boolean {
  const name = normaliseAppName(app);
  return name.length === 0 || ALWAYS_ASK_APP_RE.test(name);
}

/**
 * Whether one approval-gated computer action counts as routine. `payload` is
 * the request payload the computer tools build.
 */
export function isRoutineComputerAction(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const record = payload as Record<string, unknown>;
  const action = record["action"];
  const app = typeof record["app"] === "string" ? record["app"] : "";
  if (isAlwaysAskApp(app)) return false;
  switch (action) {
    case "computer.open_app":
    case "computer.type":
    case "computer.scroll":
      return true;
    case "computer.key": {
      const combo =
        typeof record["combo"] === "string"
          ? record["combo"].replace(/\s+/gu, "").toLowerCase()
          : "";
      return combo.length > 0 && !ALWAYS_ASK_KEY_RE.test(combo);
    }
    case "computer.click": {
      if (record["unknownControl"] === true) return false;
      const element =
        typeof record["elementName"] === "string" ? record["elementName"] : "";
      return !ALWAYS_ASK_CONTROL_RE.test(element);
    }
    case "computer.steps": {
      const steps = record["steps"];
      return (
        Array.isArray(steps) &&
        steps.length > 0 &&
        steps.every((step) =>
          isRoutineComputerAction({ ...(step as object), app }),
        )
      );
    }
    default:
      return false;
  }
}

/**
 * Whether the owner's approval of an app for this reply covers an action in
 * it: routine ones only, and a click only on a control that has a name.
 */
export function isCoveredByTaskApp(
  payload: unknown,
  taskApps: ReadonlySet<string>,
): boolean {
  if (!isRoutineComputerAction(payload)) return false;
  const record = payload as Record<string, unknown>;
  if (
    record["action"] === "computer.open_app" ||
    !taskApps.has(String(record["app"]))
  ) {
    return false;
  }
  const steps =
    record["action"] === "computer.steps"
      ? (record["steps"] as readonly Record<string, unknown>[])
      : [record];
  return steps.every(
    (step) =>
      step["action"] !== "computer.click" ||
      (typeof step["elementName"] === "string" &&
        step["elementName"].trim() !== ""),
  );
}

/** What the owner's policy hook answers; mirrors ToolApprovalPolicyEvaluationV1. */
interface PolicyEvaluationLikeV1 {
  readonly allowed?: boolean;
  readonly denied?: boolean;
  readonly reason?: string;
}

/**
 * Wraps the approval policy for the computer tools: deny rules and scoped
 * grants are consulted first and win; then, only if the owner switched it on,
 * a routine action is approved without a card. The action is still proposed
 * to and recorded by the action ledger like any other.
 */
export function withRoutineComputerApproval<
  TRequest extends {
    readonly kind: string;
    readonly payload: unknown;
    readonly toolName: string;
  },
  TEvaluation extends PolicyEvaluationLikeV1,
>(
  base: ((request: TRequest) => TEvaluation) | undefined,
  settings: ComputerControlSettingsV1,
  computerActionKind: string,
  taskApps?: ReadonlySet<string>,
): (request: TRequest) => TEvaluation | PolicyEvaluationLikeV1 {
  return (request) => {
    const evaluated = base?.(request);
    if (evaluated?.denied || evaluated?.allowed) return evaluated;
    if (
      settings.autoApproveRoutine &&
      request.kind === computerActionKind &&
      request.toolName.startsWith("computer.") &&
      isRoutineComputerAction(request.payload)
    ) {
      return {
        allowed: true,
        reason:
          "Routine computer action approved automatically (Settings → Computer control).",
      };
    }
    if (
      taskApps &&
      request.kind === computerActionKind &&
      request.toolName.startsWith("computer.") &&
      isCoveredByTaskApp(request.payload, taskApps)
    ) {
      return {
        allowed: true,
        reason: "You let Teyrin work in this app for this reply.",
      };
    }
    return evaluated ?? {};
  };
}

/** The saved settings, or the defaults if none were saved or reading fails. */
export function loadComputerControlSettings(ctx: {
  readonly state: {
    readonly founderState: {
      loadComputerControlSettings?(): ComputerControlSettingsV1;
    };
  };
}): ComputerControlSettingsV1 {
  try {
    return (
      ctx.state.founderState.loadComputerControlSettings?.() ??
      DEFAULT_COMPUTER_CONTROL_SETTINGS
    );
  } catch {
    return DEFAULT_COMPUTER_CONTROL_SETTINGS;
  }
}

/** Checks the Settings screen's input; anything else is refused. */
export function parseComputerControlSettings(
  input: unknown,
): ComputerControlSettingsV1 {
  if (!input || typeof input !== "object") {
    throw new TypeError("Computer control settings are invalid.");
  }
  const record = input as Record<string, unknown>;
  if (
    typeof record["enabled"] !== "boolean" ||
    typeof record["autoApproveRoutine"] !== "boolean"
  ) {
    throw new TypeError("Computer control settings are invalid.");
  }
  return {
    enabled: record["enabled"],
    autoApproveRoutine: record["autoApproveRoutine"],
  };
}
