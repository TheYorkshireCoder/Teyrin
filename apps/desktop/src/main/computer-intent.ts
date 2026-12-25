/**
 * When to offer the computer-control tools in a chat (M10).
 *
 * The tools are offered when a request is about using an app or the screen
 * ("open Notes and type hello", "what's on my screen?"), so an ordinary chat
 * does not carry them. Offering a tool grants nothing: every click, key and
 * keystroke still needs the owner's approval (Rule 3).
 */

import { installedAppNames } from "./installed-apps.js";

/** App names that are rarely anything else, matched in any case. */
const DISTINCT_APPS = [
  "activity monitor",
  "app store",
  "brave",
  "calculator",
  "control panel",
  "discord",
  "facetime",
  "figma",
  "file explorer",
  "finder",
  "firefox",
  "freeform",
  "google chrome",
  "chrome",
  "microsoft edge",
  "microsoft excel",
  "microsoft outlook",
  "microsoft powerpoint",
  "microsoft teams",
  "microsoft word",
  "notepad",
  "obsidian",
  "powerpoint",
  "quicktime player",
  "safari",
  "slack",
  "spotify",
  "stickies",
  "system preferences",
  "system settings",
  "telegram",
  "textedit",
  "visual studio code",
  "vs code",
  "whatsapp",
  "wordpad",
  "xcode",
  "zoom",
].join("|");

/**
 * App names that are also ordinary words ("notes", "word", "pages"): they
 * count only when capitalised, as people write app names, or followed by
 * "app".
 */
const WORD_APPS = [
  "Books",
  "Calendar",
  "Contacts",
  "Excel",
  "Keynote",
  "Mail",
  "Maps",
  "Messages",
  "Music",
  "Notes",
  "Numbers",
  "Outlook",
  "Pages",
  "Paint",
  "Photos",
  "Preview",
  "Reminders",
  "Teams",
  "Word",
].join("|");

const OPEN_VERB = String.raw`(?:open|launch|start|switch to|go to|bring up|close|quit)`;
const ACT_VERB = String.raw`(?:type|write|click|press|paste|scroll|select)`;

const NAMED_APP = String.raw`(?!(?:the|this|that|your|our|their|an?|web|mobile|ios|android|react|electron|new|whole|same|main|teyrin|desktop)\s)[\w.-]+(?:\s[\w.-]+)?\s+app\b`;

const GENERAL_RE = new RegExp(
  [
    // "open Safari", "switch to the Finder", "launch Spotify"
    String.raw`\b${OPEN_VERB}\s+(?:the\s+|my\s+)?(?:${DISTINCT_APPS})\b`,
    // "type hello in TextEdit"
    String.raw`\b${ACT_VERB}\b[^.?!\n]{0,80}\b(?:in|into|inside|on)\s+(?:the\s+|my\s+)?(?:${DISTINCT_APPS})\b`,
    // "open the notes app", "type hi in the Bear app"; not "the app",
    // "this app" or "the web app", which are usually about code.
    String.raw`\b${OPEN_VERB}\s+(?:the\s+|my\s+)?${NAMED_APP}`,
    String.raw`\b${ACT_VERB}\b[^.?!\n]{0,80}\b(?:in|into|inside)\s+(?:the\s+|my\s+)?${NAMED_APP}`,
    // "open notes on this computer", "launch it on my mac"
    String.raw`\b(?:${OPEN_VERB}|use|type|write|click)\b[^.?!\n]{0,60}\b(?:on|in)\s+(?:this|my|the)\s+(?:computer|mac|macbook|pc|laptop|machine|desktop)\b`,
    // "open notes and type hello": any app name, lower case, then an action
    String.raw`\b(?:open|launch|start|switch to)\s+(?:the\s+|my\s+)?(?:${WORD_APPS})(?:\s+app)?\s+(?:and|then)\s+(?:type|write|add|paste|click|press|make|create|start)\b`,
    // the screen and the desktop
    String.raw`\b(?:on|of|at)\s+(?:my|the)\s+(?:screen|desktop)\b`,
    String.raw`\b(?:use|using|drive)\s+(?:my|the)\s+(?:mac|computer|pc|laptop|desktop)\b`,
    String.raw`\bcontrol\s+(?:the\s+|my\s+)?(?:computer|desktop|pc|mac|laptop|screen|window|mouse|keyboard)\b`,
    // "you should have computer control", "use computer use"
    String.raw`\bcomputer[\s-](?:control|use)\b`,
    String.raw`\b(?:move|use)\s+the\s+(?:mouse|cursor|pointer)\b`,
    String.raw`\b(?:desktop\s+(?:app|window|ui|screen)|active\s+window|ui\s+automation|uia|keyboard\s+shortcut|hotkey)\b`,
    String.raw`\bpress\s+(?:the\s+)?(?:key|keys|enter|return|escape|tab)\b`,
    String.raw`\bscreenshot\s+(?:of\s+)?(?:the\s+|my\s+)?(?:desktop|screen|window)\b`,
    String.raw`\bcomputer\.(?:open_app|open_test_copy|close_test_copy|inspect_ui|screenshot|click|type|key|scroll|steps|wait|drag)\b`,
    // Teyrin looking at its own screens: "start a test copy", "UX review of Teyrin"
    String.raw`\btest\s+(?:copy|instance)\s+of\s+(?:teyrin|itself|yourself)\b`,
    String.raw`\b(?:open|start|launch|run|use|control)\s+(?:a\s+|the\s+)?test\s+copy\b`,
    String.raw`\b(?:ui|ux|design|visual|usability)(?:\s*(?:\/|and|&)\s*(?:ui|ux|design))?\s+(?:review|audit|check|pass)\b[^.?!\n]{0,60}\bteyrin\b`,
    String.raw`\bteyrin(?:'s)?\s+(?:own\s+)?(?:ui|ux|screens|interface|design)\b`,
  ].join("|"),
  "iu",
);

/** Capitalised app names after a verb: "open Notes", "type hi in Word". */
const WORD_APP_RE = new RegExp(
  [
    String.raw`\b(?:[Oo]pen|OPEN|[Ll]aunch|[Ss]tart|[Ss]witch to|[Gg]o to|[Bb]ring up|[Cc]lose|[Qq]uit)\s+(?:the\s+|my\s+)?(?:${WORD_APPS})\b`,
    String.raw`\b(?:[Tt]ype|[Ww]rite|[Cc]lick|[Pp]ress|[Pp]aste)\b[^.?!\n]{0,80}\b(?:in|into|inside)\s+(?:the\s+|my\s+)?(?:${WORD_APPS})\b`,
  ].join("|"),
  "u",
);

/**
 * Requests that depend on seeing the screen rather than reading its text:
 * UI, UX and design reviews, test copies of Teyrin, "what's on my screen".
 * Auto picks a model that reads images for these.
 */
const VISUAL_REVIEW_RE = new RegExp(
  [
    String.raw`\btest\s+(?:copy|instance)\b`,
    String.raw`\b(?:ui|ux|design|visual|usability|layout|accessibility)(?:\s*(?:\/|and|&)\s*(?:ui|ux|design))?\s+(?:review|audit|check|pass|critique)\b`,
    String.raw`\b(?:review|critique)\s+(?:the\s+|its\s+|teyrin'?s\s+)?(?:ui|ux|design|layout|screens?|interface)\b`,
    String.raw`\baudit\s+(?:the|its|my|our|this|teyrin'?s)\s+(?:ui|ux|design|layout|screens?|interface)\b`,
    String.raw`\b(?:what'?s|what\s+is)\s+on\s+(?:my|the)\s+screen\b`,
    String.raw`\b(?:look\s+at|check|see)\s+(?:my|the)\s+screen\b`,
    String.raw`\bscreenshot\b`,
  ].join("|"),
  "iu",
);

export function wantsVisualReview(prompt: string): boolean {
  return Boolean(prompt) && VISUAL_REVIEW_RE.test(prompt);
}

const USE_VERB = String.raw`(?:add|check|clear|copy|create|export|find|look|make|move|open|paste|play|put|read|rename|save|search|send|set|show|tick|type|update|write)`;

/** "Add milk to Reminders", "find the invoice in Bear": an installed app. */
function namesInstalledApp(prompt: string, apps: readonly string[]): boolean {
  return apps.some((app) => {
    // Written as the app writes its own name; the quick check comes first.
    if (!prompt.includes(app)) return false;
    const name = app.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(
      String.raw`(?:\b(?:${OPEN_VERB}|use|using)\s+(?:the\s+|my\s+)?|\b${USE_VERB}\b[^.?!\n]{0,120}\b(?:in|into|to|from|on|with)\s+(?:the\s+|my\s+)?)${name}(?![\w-]|\.\w)`,
      "u",
    ).test(prompt.replace(/^\s*[A-Z]/u, (first) => first.toLowerCase()));
  });
}

/** Whether a chat request is about using an app or the screen. */
export function wantsComputerControl(
  prompt: string,
  apps: readonly string[] = installedAppNames(),
): boolean {
  if (!prompt) return false;
  return (
    GENERAL_RE.test(prompt) ||
    WORD_APP_RE.test(prompt) ||
    namesInstalledApp(prompt, apps)
  );
}

const SHORT_FOLLOW_UP_CHARS = 160;

/** Replies that push a previous request on: "try again", "yes, do it". */
const FOLLOW_UP_RE =
  /^\s*(?:ok(?:ay)?|yes|yeah|yep|sure|please|go on|go ahead|do it|again|retry|continue|carry on)\b|\b(?:try (?:it |that |this )?again|retry|have (?:computer )?(?:access|control|permission)|(?:you|teyrin) (?:can|should be able to|are able to) (?:do|open|use|type)|it'?s (?:now )?(?:enabled|allowed|switched on|turned on)|i(?:'ve| have) (?:now )?(?:enabled|allowed|granted|turned on|switched on))\b/iu;

/**
 * Whether a turn is about using an app or the screen, counting short
 * follow-ups ("try again", "yes, you have access now") to one of the last
 * two requests that was. Any other message stands on its own.
 */
export function conversationWantsComputerControl(
  prompt: string,
  recentMessages: readonly {
    readonly content: string;
    readonly role: string;
  }[] = [],
): boolean {
  if (wantsComputerControl(prompt)) return true;
  const trimmed = prompt.trim();
  if (trimmed.length > SHORT_FOLLOW_UP_CHARS || !FOLLOW_UP_RE.test(trimmed)) {
    return false;
  }
  return recentMessages
    .filter((message) => message.role === "user")
    .slice(-2)
    .some((message) => wantsComputerControl(message.content));
}

/** Platforms with a computer-control driver. */
export function computerControlSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "darwin" || platform === "win32" || platform === "linux";
}
