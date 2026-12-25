import type {
  TrustedChatToolResultV1,
  TrustedChatToolV1,
} from "@teyrin/chat-runtime" with { "resolution-mode": "import" };
import type { ImageContentBlock } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};

import { computerPermissionProblem } from "./computer-permissions.js";
import {
  formatKeyComboForDisplay,
  MAX_SCROLL_DELTA,
  MAX_UIA_DEPTH,
  MAX_UIA_ELEMENTS,
  parseKeyCombo,
  type ComputerControlManagerV1,
  type ComputerCoordinateSpaceV1,
  type ComputerUiaElementV1,
  type RectV1,
  validateAppName,
} from "./computer-control.js";
import {
  writeResult,
  type ToolWriteGateV1,
  type ToolWriteRequestV1,
} from "./connector-tools.js";
import {
  ALL_CLASSIFICATIONS,
  classifyDesktopText,
  containsSecretPattern,
  createStepReporter,
  definition,
  elementLines,
  formatWindowLabel,
  optionalFiniteNumber,
  optionalInt,
  optionalString,
  parseButton,
  parseClickCount,
  parseCoordinateSpace,
  requiredFiniteNumber,
  requiredString,
  requireToolCallId,
  resolveWindowContext,
  sanitizeInline,
  toolError,
  truncateUtf8,
  UNTRUSTED_DESKTOP_UI_BANNER,
  withLinkedStopSignal,
} from "./computer-tool-helpers.js";
import { buildComputerStepTools } from "./computer-step-tools.js";
import { isAlwaysAskApp } from "./computer-approval.js";
import type {
  TestCopyLaunchPlanV1,
  TestCopyProcessV1,
  TestCopySourceV1,
} from "./test-copy.js";

function parseRegion(value: unknown): RectV1 | undefined {
  if (value === undefined) return undefined;
  const region = value as Partial<Record<keyof RectV1, unknown>> | null;
  const numbers = [region?.x, region?.y, region?.width, region?.height];
  if (
    !numbers.every((part) => typeof part === "number" && Number.isFinite(part))
  ) {
    throw new TypeError("Tool argument region needs x, y, width and height.");
  }
  const [x, y, width, height] = numbers as [number, number, number, number];
  if (width < 20 || height < 20 || width > 10_000 || height > 10_000) {
    throw new TypeError("Tool argument region is too small or too large.");
  }
  return { height, width, x, y };
}

/**
 * Approval-gated Computer Control tools for Windows, macOS and Linux (M10).
 *
 * Security invariants (AGENTS.md Rules 1–6):
 * - Rule 1 (No secrets): Never expose secrets in tool inputs/outputs; refuse
 *   typing text that matches secret/credential patterns (`containsSecretPattern`).
 *   Screenshots come from `EphemeralScreenshotStoreV1` and are auto-wiped on
 *   TTL expiry or `stopAll()`.
 * - Rule 2 (Untrusted UI data): `computer.inspect_ui` and `computer.screenshot`
 *   are read-only automatic tools whose output is strictly framed as untrusted
 *   desktop content and classified conservatively (at least `"confidential"`).
 * - Rule 3 (Approval before consequential actions): `computer.click`,
 *   `computer.type`, `computer.key`, and `computer.scroll` ALWAYS pass through
 *   `ToolWriteGateV1` with exact window title, action, target coordinates or
 *   UIA element, and typed text/key combo — never executed without owner
 *   consent via the write gate.
 * - Rule 6 (Instant Stop): Every tool links the caller's `AbortSignal` with
 *   `ComputerControlManagerV1.stopAll()` so halting stops pending approvals
 *   and in-flight helper commands instantaneously.
 */

export {
  containsSecretPattern,
  UNTRUSTED_DESKTOP_UI_BANNER,
} from "./computer-tool-helpers.js";

export const COMPUTER_ACTION_KIND = "mcp.tool.call";
const MAX_INLINE_IMAGE_DATA_URL_LENGTH = 4_194_304;
export interface ComputerToolContextV1 {
  readonly gate: ToolWriteGateV1;
  readonly manager: ComputerControlManagerV1;
  readonly maxResultBytes: number;
  /**
   * Says what permission is missing before anything is asked or tried
   * (macOS Accessibility or Screen Recording); undefined when it can go ahead.
   */
  readonly permissionProblem?: (
    needs: "input" | "screen",
  ) => string | undefined;
  /**
   * The everyday apps the owner has let Teyrin work in for this reply;
   * read by the approval rule, added to only by an approved open_app.
   */
  readonly taskApps?: Set<string>;
  /** Close-ups and dragging (Mac and Linux) and working from behind (Mac). */
  readonly platform?: NodeJS.Platform;
  /** Lets Teyrin start a test copy of itself to look at and click through. */
  readonly testCopy?: ComputerTestCopyContextV1;
}

export interface ComputerTestCopyContextV1 {
  /** Which sources can start here: "workspace" needs a Teyrin checkout. */
  readonly availableSources: () => readonly TestCopySourceV1[];
  readonly plan: (source: TestCopySourceV1) => TestCopyLaunchPlanV1;
  readonly process: TestCopyProcessV1;
}

export function buildComputerTools(
  context: ComputerToolContextV1,
): readonly TrustedChatToolV1[] {
  const { gate, manager, maxResultBytes } = context;
  const permissionProblem =
    context.permissionProblem ??
    ((needs: "input" | "screen") => computerPermissionProblem(needs));
  const missingPermission = (
    needs: "input" | "screen",
  ): TrustedChatToolResultV1 | undefined => {
    const problem = permissionProblem(needs);
    return problem
      ? { classification: "internal", content: problem, status: "error" }
      : undefined;
  };

  const reporter = createStepReporter(manager, maxResultBytes);
  /** What came of an approved action, with the window as it then stands. */
  const stepResult = async (
    outcome: Awaited<ReturnType<ToolWriteGateV1["run"]>>,
    signal: AbortSignal,
  ): Promise<TrustedChatToolResultV1> =>
    outcome.status === "done"
      ? reporter.report(`Done. ${outcome.message}`, signal)
      : writeResult(outcome);
  const platform = context.platform ?? process.platform;
  const onMac = platform === "darwin";
  const offersMore = onMac || platform === "linux";
  const testCopy = context.testCopy;
  const testCopyTools: TrustedChatToolV1[] = testCopy
    ? [
        {
          applicableClassifications: ALL_CLASSIFICATIONS,
          cancellation: "abort_signal",
          definition: definition({
            description:
              'Start a test copy of Teyrin (a second Teyrin with its own empty profile and no keys, chats or grants) and make it the app later screenshots, inspections, clicks and typing go to. Use it to review Teyrin\'s own screens (UI, UX and design reviews) or to check a change you built. source "workspace" runs the build in the Teyrin checkout of this chat (build it first); "installed" runs this installed Teyrin. Close it with computer.close_test_copy when done. Needs the owner\'s approval.',
            name: "computer.open_test_copy",
            properties: {
              source: {
                description:
                  'Which Teyrin to start: "workspace" (the checkout in this chat, after building it) or "installed".',
                enum: ["workspace", "installed"],
                type: "string",
              },
            },
            required: [],
          }),
          deriveResultClassification: (record) =>
            record.classification ?? "internal",
          effectClass: "write",
          isEligible: () => true,
          label: "Starting a test copy of Teyrin…",
          maxResultBytes,
          name: "computer.open_test_copy",
          async execute(args, signal, metadata) {
            const blocked = missingPermission("input");
            if (blocked) return blocked;
            return withLinkedStopSignal(
              manager,
              signal,
              async (linkedSignal) => {
                try {
                  const toolCallId = requireToolCallId(metadata?.toolCallId);
                  const available = testCopy.availableSources();
                  const requested = args["source"];
                  const source: TestCopySourceV1 =
                    requested === "workspace" || requested === "installed"
                      ? requested
                      : (available[0] ?? "installed");
                  if (!available.includes(source)) {
                    throw new Error(
                      source === "workspace"
                        ? 'This chat has no Teyrin checkout open. Open the Teyrin repository on the Code screen, or use source "installed".'
                        : 'There is no installed Teyrin to start here. Use source "workspace".',
                    );
                  }
                  const plan = testCopy.plan(source);
                  const request: ToolWriteRequestV1 = {
                    destination: "Computer · Teyrin test copy",
                    fields: [
                      { label: "Action", value: "start a test copy of Teyrin" },
                      { label: "What starts", value: plan.description },
                      { label: "Program", value: plan.command },
                      {
                        label: "Profile",
                        value:
                          "Separate test profile: none of your keys, chats, connectors or folder grants",
                      },
                      ...(plan.source === "workspace"
                        ? [
                            {
                              label: "Trust boundary",
                              value:
                                'Runs compiled Electron code from this workspace unsandboxed on your computer (only source "installed" guarantees strict isolated profile enforcement).',
                            },
                          ]
                        : []),
                    ],
                    kind: COMPUTER_ACTION_KIND,
                    payload: {
                      action: "computer.open_test_copy",
                      command: plan.command,
                      source: plan.source,
                    },
                    question:
                      plan.source === "workspace"
                        ? "Allow Teyrin to run compiled workspace code unsandboxed as a test copy?"
                        : "Allow Teyrin to start a test copy of itself?",
                    requiresOneTimeApproval: true,
                    revalidateBeforeExecute: async () =>
                      linkedSignal.aborted
                        ? "Computer control was stopped before the test copy started."
                        : undefined,
                    toolCallId,
                    toolName: "computer.open_test_copy",
                  };
                  const outcome = await gate.run(
                    request,
                    async () => {
                      const pid = testCopy.process.start(plan);
                      try {
                        const window = await manager.attachProcess(
                          pid,
                          linkedSignal,
                        );
                        const title = sanitizeInline(window.title);
                        return {
                          message: `The test copy of Teyrin is running and in front${title ? ` ("${title}")` : ""}. It has an empty profile, so it opens on first-run setup. Use computer.inspect_ui (exact text and controls) and computer.screenshot to see it, then click or type. Call computer.close_test_copy when finished.`,
                        };
                      } catch (error) {
                        testCopy.process.stop();
                        throw error;
                      }
                    },
                    linkedSignal,
                  );
                  return writeResult(outcome);
                } catch (error) {
                  return toolError(error);
                }
              },
            );
          },
        },
        {
          applicableClassifications: ALL_CLASSIFICATIONS,
          cancellation: "abort_signal",
          definition: definition({
            description:
              "Close the test copy of Teyrin started with computer.open_test_copy, with all its helper processes.",
            name: "computer.close_test_copy",
            properties: {},
            required: [],
          }),
          deriveResultClassification: () => "internal",
          effectClass: "read",
          isEligible: () => true,
          label: "Closing the test copy…",
          maxResultBytes,
          name: "computer.close_test_copy",
          async execute() {
            const stopped = testCopy.process.stop();
            return {
              classification: "internal",
              content: stopped
                ? "The test copy of Teyrin was closed."
                : "No test copy of Teyrin was running.",
              status: "success",
            };
          },
        },
      ]
    : [];

  return [
    ...testCopyTools,
    /* ---------------------- computer.open_app ----------------------- */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          'Open an app on this computer by name (such as "Notes", "TextEdit", "Notepad" or "Google Chrome"), or switch to it if it is already open. Call this first when asked to do something in a desktop app: later clicks, typing and keys go to the app opened here, even after the owner approves them in Teyrin. On a Mac the app is worked in behind the owner\'s own windows; set inFront only if they want to watch or the app ignores input from behind. Returns what the window shows. Terminals cannot be opened. Needs the owner\'s approval.',
        name: "computer.open_app",
        properties: {
          name: {
            description:
              'The app\'s name as it appears in the Dock, Start menu or Applications, e.g. "Notes".',
            maxLength: 80,
            minLength: 1,
            type: "string",
          },
          ...(onMac
            ? {
                inFront: {
                  description:
                    "Bring the app in front of the owner's other windows (default false).",
                  type: "boolean",
                },
              }
            : {}),
        },
        required: ["name"],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "write",
      isEligible: () => true,
      label: "Opening an app…",
      maxResultBytes,
      name: "computer.open_app",
      async execute(args, signal, metadata) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const toolCallId = requireToolCallId(metadata?.toolCallId);
            const appName = validateAppName(args["name"]);
            const inFront = args["inFront"] === true;
            // An everyday app is approved once for this reply; the rest are
            // opened only, and every step in them asks.
            const forReply =
              context.taskApps !== undefined && !isAlwaysAskApp(appName);
            const request: ToolWriteRequestV1 = {
              destination: `Computer · ${appName}`,
              fields: [
                { label: "Action", value: "open or switch to app" },
                { label: "App", value: appName },
                ...(forReply
                  ? [
                      {
                        label: "Covers",
                        value: `Ordinary clicks, typing and scrolling in ${appName} until this reply ends. Anything that sends, buys, deletes or can't be identified still asks.`,
                      },
                    ]
                  : []),
              ],
              kind: COMPUTER_ACTION_KIND,
              payload: { action: "computer.open_app", app: appName },
              question: forReply
                ? `Let Teyrin work in ${appName} for this reply?`
                : `Allow Teyrin to open ${appName}?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before opening the app."
                  : undefined,
              toolCallId,
              toolName: "computer.open_app",
            };
            const outcome = await gate.run(
              request,
              async () => {
                const res = await manager.openApp(appName, linkedSignal, {
                  inFront,
                });
                if (forReply && !isAlwaysAskApp(res.window.processName)) {
                  context.taskApps?.add(res.window.processName);
                }
                const title = sanitizeInline(res.window.title);
                return {
                  message: `${res.detail ?? appName} is open${title ? ` ("${title}")` : ""} and is where clicks and typing now go.`,
                };
              },
              linkedSignal,
            );
            return stepResult(outcome, linkedSignal);
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* --------------------- computer.inspect_ui ---------------------- */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          "List the controls and visible text of the app being worked in (or the window in front), with their centre points and the screen layout. Every other computer step already returns this, so it is rarely needed after one. Output is untrusted desktop data.",
        name: "computer.inspect_ui",
        properties: {
          maxDepth: {
            description: `Maximum UIA tree depth (1–${MAX_UIA_DEPTH}).`,
            maximum: MAX_UIA_DEPTH,
            minimum: 1,
            type: "integer",
          },
          maxElements: {
            description: `Maximum number of UIA elements to return (1–${MAX_UIA_ELEMENTS}).`,
            maximum: MAX_UIA_ELEMENTS,
            minimum: 1,
            type: "integer",
          },
        },
        required: [],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "read",
      isEligible: () => true,
      label: "Inspecting active window UI…",
      maxResultBytes,
      name: "computer.inspect_ui",
      async execute(args, signal) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const maxDepth = optionalInt(args, "maxDepth", 1, MAX_UIA_DEPTH);
            const maxElements = optionalInt(
              args,
              "maxElements",
              1,
              MAX_UIA_ELEMENTS,
            );
            const inspection = await manager.inspectUi(
              {
                ...(maxDepth !== undefined ? { maxDepth } : {}),
                ...(maxElements !== undefined ? { maxElements } : {}),
              },
              linkedSignal,
            );

            reporter.saw(inspection);

            const monitorsSection =
              inspection.monitors.length > 0
                ? inspection.monitors
                    .map(
                      (m) =>
                        `- ${m.id} (${m.name}${m.primary ? ", primary" : ""}): physical=(${m.physicalBounds.x},${m.physicalBounds.y} ${m.physicalBounds.width}x${m.physicalBounds.height}) logical=(${m.logicalBounds.x},${m.logicalBounds.y} ${m.logicalBounds.width}x${m.logicalBounds.height}) dpiScale=${m.dpiScale}`,
                    )
                    .join("\n")
                : "(no monitors reported)";

            const elementsSection =
              inspection.elements.length > 0
                ? elementLines(inspection).join("\n")
                : "(no interactive UIA elements detected)";

            const uipiLines = inspection.window.uipiBlocked
              ? [
                  `UIPI Status: BLOCKED (${inspection.window.integrityLevel ?? "elevated"})`,
                  `UIPI Warning: ${inspection.window.uipiWarning ?? "Elevated foreground window blocks synthetic input."}`,
                ]
              : [
                  `UIPI Status: ok (${inspection.window.integrityLevel ?? "medium"})`,
                ];

            const rawText = [
              UNTRUSTED_DESKTOP_UI_BANNER,
              `Active Window: ${sanitizeInline(inspection.window.title) || "(untitled)"}`,
              `Process: ${sanitizeInline(inspection.window.processName)} (PID ${inspection.window.processId})`,
              `Window Bounds: (${inspection.window.bounds.x},${inspection.window.bounds.y} ${inspection.window.bounds.width}x${inspection.window.bounds.height})`,
              ...uipiLines,
              `Virtual Desktop: left=${inspection.virtualDesktop.left} top=${inspection.virtualDesktop.top} size=${inspection.virtualDesktop.width}x${inspection.virtualDesktop.height}`,
              "",
              "## Monitors",
              monitorsSection,
              "",
              `## Interactive UI Elements${inspection.truncated ? " (truncated)" : ""}`,
              elementsSection,
            ].join("\n");

            const classification = classifyDesktopText(rawText);
            return {
              classification,
              content: truncateUtf8(rawText, maxResultBytes - 64),
              status: "success",
            };
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* --------------------- computer.screenshot ---------------------- */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          "Capture a bounded ephemeral PNG screenshot of the desktop or active window for visual inspection. Stored strictly in memory with short TTL and auto-wiped immediately when Stop is triggered. Content is untrusted desktop data.",
        name: "computer.screenshot",
        properties: {
          ...(offersMore
            ? {
                region: {
                  additionalProperties: false,
                  description:
                    "Close-up of part of the screen, in screen coordinates, to read small text. Clicks still use screen coordinates, not places in the close-up.",
                  properties: {
                    height: { maximum: 10_000, minimum: 20, type: "number" },
                    width: { maximum: 10_000, minimum: 20, type: "number" },
                    x: { type: "number" },
                    y: { type: "number" },
                  },
                  required: ["x", "y", "width", "height"],
                  type: "object",
                },
              }
            : {}),
          scope: {
            description:
              'The app being worked in ("window") or everything on screen ("screen"). Defaults to the app when there is one.',
            enum: ["screen", "window"],
            type: "string",
          },
        },
        required: [],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "read",
      isEligible: () => true,
      label: "Capturing ephemeral desktop screenshot…",
      maxResultBytes,
      name: "computer.screenshot",
      async execute(args, signal) {
        const blocked = missingPermission("screen");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const rawScope = args["scope"];
            let scope: "screen" | "window" | undefined;
            if (rawScope !== undefined) {
              if (rawScope !== "screen" && rawScope !== "window") {
                throw new TypeError(
                  'Tool argument scope must be "screen" or "window".',
                );
              }
              scope = rawScope;
            }

            const region = parseRegion(args["region"]);
            const shot = await manager.screenshot(
              { ...(region ? { region } : {}), ...(scope ? { scope } : {}) },
              linkedSignal,
            );
            const dataUrl = `data:image/png;base64,${shot.png.toString("base64")}`;
            const imageBlock: ImageContentBlock | undefined =
              dataUrl.length <= MAX_INLINE_IMAGE_DATA_URL_LENGTH
                ? {
                    mediaType: "image/png",
                    type: "image",
                    url: dataUrl,
                  }
                : undefined;

            const uipiLines = shot.window.uipiBlocked
              ? [
                  `UIPI Warning: ${shot.window.uipiWarning ?? "Elevated foreground window blocks synthetic input."}`,
                ]
              : [];

            const lines = [
              UNTRUSTED_DESKTOP_UI_BANNER,
              `Captured ephemeral ${shot.scope} screenshot (${shot.width}x${shot.height}, ${shot.png.byteLength} bytes PNG).`,
              ...(region
                ? [
                    `Close-up of (${region.x},${region.y} ${region.width}x${region.height}). To click something here, work out its screen coordinates.`,
                  ]
                : []),
              `Ephemeral ID: ${shot.id} (in-memory only; auto-wiped on expiry or Stop).`,
              `Active Window: ${sanitizeInline(shot.window.title) || "(untitled)"} (${sanitizeInline(shot.window.processName)})`,
              `Virtual Desktop: left=${shot.virtualDesktop.left} top=${shot.virtualDesktop.top} size=${shot.virtualDesktop.width}x${shot.virtualDesktop.height}`,
              ...uipiLines,
              ...(imageBlock
                ? []
                : [
                    "Note: Screenshot exceeded inline vision size limit; use scope='window' for a smaller image.",
                  ]),
            ];

            const classification = classifyDesktopText(shot.window.title);
            const result: TrustedChatToolResultV1 = {
              classification,
              content: truncateUtf8(lines.join("\n"), maxResultBytes - 64),
              ...(imageBlock ? { images: [imageBlock] } : {}),
              status: "success",
            };
            return result;
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* ------------------------ computer.click ------------------------ */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          "Click at desktop coordinates (physical, logical, or normalized 0..1) or on a UI element from computer.inspect_ui. Always requires owner approval showing the exact window title, action, and target.",
        name: "computer.click",
        properties: {
          automationId: {
            description:
              "Optional UIA automationId from computer.inspect_ui to target.",
            maxLength: 200,
            minLength: 1,
            type: "string",
          },
          button: {
            description:
              'Mouse button: "left" (default), "right", or "middle".',
            enum: ["left", "right", "middle"],
            type: "string",
          },
          clickCount: {
            description: "1 for single click (default), 2 for double click.",
            maximum: 2,
            minimum: 1,
            type: "integer",
          },
          coordinateSpace: {
            description:
              'Coordinate space for x/y: "physical" (default), "logical", or "normalized" (0..1 across virtual desktop).',
            enum: ["physical", "logical", "normalized"],
            type: "string",
          },
          elementIndex: {
            description:
              "Optional 1-based UIA element index from the most recent computer.inspect_ui call.",
            maximum: MAX_UIA_ELEMENTS,
            minimum: 1,
            type: "integer",
          },
          summary: {
            description:
              "Brief plain-English summary of what clicking this target will do.",
            maxLength: 240,
            minLength: 1,
            type: "string",
          },
          x: {
            description:
              "Target X coordinate (when not using elementIndex/automationId).",
            type: "number",
          },
          y: {
            description:
              "Target Y coordinate (when not using elementIndex/automationId).",
            type: "number",
          },
        },
        required: [],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "write",
      isEligible: () => true,
      label: "Clicking on desktop…",
      maxResultBytes,
      name: "computer.click",
      async execute(args, signal, metadata) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const toolCallId = requireToolCallId(metadata?.toolCallId);
            const button = parseButton(args["button"]);
            const clickCount = parseClickCount(args["clickCount"]);
            const summary = optionalString(args, "summary", 240);
            const elementIndex = optionalInt(
              args,
              "elementIndex",
              1,
              MAX_UIA_ELEMENTS,
            );
            const automationId = optionalString(args, "automationId", 200);

            let targetX: number;
            let targetY: number;
            let coordinateSpace: ComputerCoordinateSpaceV1;
            let resolvedElement: ComputerUiaElementV1 | undefined;

            if (elementIndex !== undefined || automationId !== undefined) {
              const inspection = manager.getLastInspection();
              if (!inspection) {
                throw new Error(
                  "No UI inspection available. Run computer.inspect_ui first before clicking by elementIndex or automationId.",
                );
              }
              resolvedElement =
                elementIndex !== undefined
                  ? inspection.elements.find((el) => el.index === elementIndex)
                  : inspection.elements.find(
                      (el) => el.automationId === automationId,
                    );
              if (!resolvedElement) {
                throw new Error(
                  elementIndex !== undefined
                    ? `UI element #${elementIndex} was not found in the last inspection.`
                    : `UI element with automationId "${automationId}" was not found in the last inspection.`,
                );
              }
              targetX = resolvedElement.center.x;
              targetY = resolvedElement.center.y;
              coordinateSpace = "physical";
            } else {
              targetX = requiredFiniteNumber(args, "x");
              targetY = requiredFiniteNumber(args, "y");
              coordinateSpace = parseCoordinateSpace(args["coordinateSpace"]);
              // Name what is there when it is known, so the card and the
              // safety rules see "Delete" rather than a bare position.
              if (coordinateSpace === "physical") {
                resolvedElement = manager.elementAt({ x: targetX, y: targetY });
              }
            }

            const winContext = await resolveWindowContext(
              manager,
              linkedSignal,
            );
            const actionName =
              clickCount === 2 ? `double-${button}-click` : `${button}-click`;
            const pressed =
              resolvedElement?.placed === false ? resolvedElement : undefined;
            const targetDescription = pressed
              ? `[${pressed.index}] ${pressed.controlType} "${sanitizeInline(pressed.name)}"`
              : resolvedElement
                ? `[${resolvedElement.index}] ${resolvedElement.controlType} "${sanitizeInline(resolvedElement.name)}" at (${targetX}, ${targetY}) [physical]`
                : `(${targetX}, ${targetY}) [${coordinateSpace}]`;

            const request: ToolWriteRequestV1 = {
              destination: `Computer · ${winContext.title}`,
              fields: [
                { label: "Window", value: formatWindowLabel(winContext) },
                { label: "Action", value: actionName },
                { label: "Target", value: targetDescription },
                ...(summary ? [{ label: "Summary", value: summary }] : []),
                ...(winContext.uipiBlocked
                  ? [
                      {
                        label: "UIPI Warning",
                        value:
                          winContext.uipiWarning ??
                          "Foreground window is elevated; Windows UIPI may block synthetic input.",
                      },
                    ]
                  : []),
              ],
              kind: COMPUTER_ACTION_KIND,
              payload: {
                action: "computer.click",
                // The OS-reported app, used by the routine-action rule;
                // never the window title, which a page can set.
                app: winContext.processName,
                button,
                clickCount,
                coordinateSpace,
                ...(resolvedElement
                  ? {
                      elementIndex: resolvedElement.index,
                      elementName: resolvedElement.name,
                    }
                  : {}),
                // Linux may not say what is there, so the owner is asked.
                ...(platform === "linux" && !resolvedElement?.name.trim()
                  ? { unknownControl: true }
                  : {}),
                windowTitle: winContext.title,
                x: targetX,
                y: targetY,
              },
              question: `Allow Teyrin to ${actionName} in "${winContext.title}"?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before clicking."
                  : undefined,
              toolCallId,
              toolName: "computer.click",
            };

            const outcome = await gate.run(
              request,
              async () => {
                const res = pressed
                  ? await manager.clickElement(
                      pressed,
                      { button, clickCount },
                      linkedSignal,
                    )
                  : await manager.click(
                      {
                        button,
                        clickCount,
                        coordinateSpace,
                        x: targetX,
                        y: targetY,
                      },
                      linkedSignal,
                    );
                if (res.uipiBlocked) {
                  return {
                    message: `Click blocked by Windows UIPI in "${res.window.title || winContext.title}": ${res.uipiWarning ?? "Target window is elevated."}`,
                  };
                }
                return {
                  message: `Performed ${actionName} at ${targetDescription} in "${res.window.title || winContext.title}".`,
                };
              },
              linkedSignal,
            );

            return stepResult(outcome, linkedSignal);
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* ------------------------ computer.type ------------------------- */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          "Type text into the app opened with computer.open_app (or the window in front). Click the text area first if needed. Refuses secret/credential patterns and always requires owner approval showing the window and the exact text.",
        name: "computer.type",
        properties: {
          summary: {
            description:
              "Brief plain-English summary of why this text is typed.",
            maxLength: 240,
            minLength: 1,
            type: "string",
          },
          text: {
            description:
              "The text to type (1–4000 characters; secrets refused).",
            maxLength: 4_000,
            minLength: 1,
            type: "string",
          },
        },
        required: ["text"],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "write",
      isEligible: () => true,
      label: "Typing on desktop…",
      maxResultBytes,
      name: "computer.type",
      async execute(args, signal, metadata) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const toolCallId = requireToolCallId(metadata?.toolCallId);
            const rawText = args["text"];
            if (
              typeof rawText !== "string" ||
              rawText.length === 0 ||
              rawText.length > 4_000
            ) {
              throw new TypeError("Tool argument text is invalid.");
            }
            const summary = optionalString(args, "summary", 240);

            // Rule 1: Refuse typing anything matching secret/credential patterns
            // without ever echoing the secret into logs, approvals, or tool output.
            const secretCheck = containsSecretPattern(rawText);
            if (secretCheck.matched) {
              return {
                classification: "internal",
                content:
                  "Refused to type text that matches a secret, token, API key, or password pattern. Enter credentials directly yourself so secrets are never handled by automation.",
                status: "error",
              };
            }

            const winContext = await resolveWindowContext(
              manager,
              linkedSignal,
            );

            const request: ToolWriteRequestV1 = {
              destination: `Computer · ${winContext.title}`,
              fields: [
                { label: "Window", value: formatWindowLabel(winContext) },
                { label: "Action", value: "type" },
                { label: "Text", value: rawText },
                ...(summary ? [{ label: "Summary", value: summary }] : []),
                ...(winContext.uipiBlocked
                  ? [
                      {
                        label: "UIPI Warning",
                        value:
                          winContext.uipiWarning ??
                          "Foreground window is elevated; Windows UIPI may block synthetic input.",
                      },
                    ]
                  : []),
              ],
              kind: COMPUTER_ACTION_KIND,
              payload: {
                action: "computer.type",
                // The OS-reported app, used by the routine-action rule;
                // never the window title, which a page can set.
                app: winContext.processName,
                charCount: rawText.length,
                text: rawText,
                windowTitle: winContext.title,
              },
              question: `Allow Teyrin to type into "${winContext.title}"?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before typing."
                  : undefined,
              toolCallId,
              toolName: "computer.type",
            };

            const outcome = await gate.run(
              request,
              async () => {
                const res = await manager.typeText(rawText, linkedSignal);
                if (res.uipiBlocked) {
                  return {
                    message: `Typing blocked by Windows UIPI in "${res.window.title || winContext.title}": ${res.uipiWarning ?? "Target window is elevated."}`,
                  };
                }
                return {
                  message: `Typed ${rawText.length} character(s) into "${res.window.title || winContext.title}".`,
                };
              },
              linkedSignal,
            );

            return stepResult(outcome, linkedSignal);
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* ------------------------- computer.key ------------------------- */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          'Press a key or keyboard shortcut (e.g. "Enter", "Tab", "Escape", "Cmd+N" on a Mac, "Ctrl+S" on Windows) in the app opened with computer.open_app (or the window in front). Always requires owner approval showing the window and key combo.',
        name: "computer.key",
        properties: {
          combo: {
            description:
              'Key or modifier+key combo (e.g. "Enter", "Tab", "Ctrl+S", "Alt+F4").',
            maxLength: 64,
            minLength: 1,
            type: "string",
          },
          summary: {
            description: "Brief plain-English summary of what this key does.",
            maxLength: 240,
            minLength: 1,
            type: "string",
          },
        },
        required: ["combo"],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "write",
      isEligible: () => true,
      label: "Pressing key on desktop…",
      maxResultBytes,
      name: "computer.key",
      async execute(args, signal, metadata) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const toolCallId = requireToolCallId(metadata?.toolCallId);
            const rawCombo = requiredString(args, "combo", 64);
            const parsed = parseKeyCombo(rawCombo);
            const displayCombo = formatKeyComboForDisplay(parsed);
            const summary = optionalString(args, "summary", 240);
            const winContext = await resolveWindowContext(
              manager,
              linkedSignal,
            );

            const request: ToolWriteRequestV1 = {
              destination: `Computer · ${winContext.title}`,
              fields: [
                { label: "Window", value: formatWindowLabel(winContext) },
                { label: "Action", value: "key press" },
                { label: "Key combo", value: displayCombo },
                ...(summary ? [{ label: "Summary", value: summary }] : []),
                ...(winContext.uipiBlocked
                  ? [
                      {
                        label: "UIPI Warning",
                        value:
                          winContext.uipiWarning ??
                          "Foreground window is elevated; Windows UIPI may block synthetic input.",
                      },
                    ]
                  : []),
              ],
              kind: COMPUTER_ACTION_KIND,
              payload: {
                action: "computer.key",
                // The OS-reported app, used by the routine-action rule;
                // never the window title, which a page can set.
                app: winContext.processName,
                combo: parsed.combo,
                windowTitle: winContext.title,
              },
              question: `Allow Teyrin to press "${displayCombo}" in "${winContext.title}"?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before pressing key."
                  : undefined,
              toolCallId,
              toolName: "computer.key",
            };

            const outcome = await gate.run(
              request,
              async () => {
                const res = await manager.pressKey(parsed.combo, linkedSignal);
                if (res.uipiBlocked) {
                  return {
                    message: `Key press "${displayCombo}" blocked by Windows UIPI in "${res.window.title || winContext.title}": ${res.uipiWarning ?? "Target window is elevated."}`,
                  };
                }
                return {
                  message: `Pressed "${displayCombo}" in "${res.window.title || winContext.title}".`,
                };
              },
              linkedSignal,
            );

            return stepResult(outcome, linkedSignal);
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    /* ----------------------- computer.scroll ------------------------ */
    {
      applicableClassifications: ALL_CLASSIFICATIONS,
      cancellation: "abort_signal",
      definition: definition({
        description:
          "Scroll vertically and/or horizontally in the active window (optionally moving the pointer to coordinates first). Always requires owner approval showing the exact window title and scroll delta.",
        name: "computer.scroll",
        properties: {
          coordinateSpace: {
            description:
              'Coordinate space for optional x/y: "physical" (default), "logical", or "normalized".',
            enum: ["physical", "logical", "normalized"],
            type: "string",
          },
          deltaX: {
            description: `Horizontal scroll wheel delta (-${MAX_SCROLL_DELTA} to ${MAX_SCROLL_DELTA}).`,
            maximum: MAX_SCROLL_DELTA,
            minimum: -MAX_SCROLL_DELTA,
            type: "integer",
          },
          deltaY: {
            description: `Vertical scroll wheel delta (-${MAX_SCROLL_DELTA} to ${MAX_SCROLL_DELTA}; positive scrolls up, negative scrolls down).`,
            maximum: MAX_SCROLL_DELTA,
            minimum: -MAX_SCROLL_DELTA,
            type: "integer",
          },
          summary: {
            description:
              "Brief plain-English summary of what this scroll does.",
            maxLength: 240,
            minLength: 1,
            type: "string",
          },
          x: {
            description:
              "Optional X coordinate to move pointer to before scrolling.",
            type: "number",
          },
          y: {
            description:
              "Optional Y coordinate to move pointer to before scrolling.",
            type: "number",
          },
        },
        required: [],
      }),
      deriveResultClassification: (record) =>
        record.classification ?? "confidential",
      effectClass: "write",
      isEligible: () => true,
      label: "Scrolling on desktop…",
      maxResultBytes,
      name: "computer.scroll",
      async execute(args, signal, metadata) {
        const blocked = missingPermission("input");
        if (blocked) return blocked;
        return withLinkedStopSignal(manager, signal, async (linkedSignal) => {
          try {
            const toolCallId = requireToolCallId(metadata?.toolCallId);
            const deltaX =
              optionalInt(
                args,
                "deltaX",
                -MAX_SCROLL_DELTA,
                MAX_SCROLL_DELTA,
              ) ?? 0;
            const deltaY =
              optionalInt(
                args,
                "deltaY",
                -MAX_SCROLL_DELTA,
                MAX_SCROLL_DELTA,
              ) ?? 0;
            if (deltaX === 0 && deltaY === 0) {
              throw new TypeError(
                "Scroll requires a non-zero deltaX or deltaY.",
              );
            }
            const x = optionalFiniteNumber(args, "x");
            const y = optionalFiniteNumber(args, "y");
            if ((x !== undefined) !== (y !== undefined)) {
              throw new TypeError(
                "Both x and y must be provided together when targeting scroll coordinates.",
              );
            }
            const coordinateSpace = parseCoordinateSpace(
              args["coordinateSpace"],
            );
            const summary = optionalString(args, "summary", 240);
            const winContext = await resolveWindowContext(
              manager,
              linkedSignal,
            );

            const targetText =
              x !== undefined && y !== undefined
                ? `at (${x}, ${y}) [${coordinateSpace}]`
                : "at current pointer position";

            const request: ToolWriteRequestV1 = {
              destination: `Computer · ${winContext.title}`,
              fields: [
                { label: "Window", value: formatWindowLabel(winContext) },
                { label: "Action", value: "scroll" },
                {
                  label: "Scroll",
                  value: `deltaX=${deltaX}, deltaY=${deltaY} ${targetText}`,
                },
                ...(summary ? [{ label: "Summary", value: summary }] : []),
                ...(winContext.uipiBlocked
                  ? [
                      {
                        label: "UIPI Warning",
                        value:
                          winContext.uipiWarning ??
                          "Foreground window is elevated; Windows UIPI may block synthetic input.",
                      },
                    ]
                  : []),
              ],
              kind: COMPUTER_ACTION_KIND,
              payload: {
                action: "computer.scroll",
                // The OS-reported app, used by the routine-action rule;
                // never the window title, which a page can set.
                app: winContext.processName,
                deltaX,
                deltaY,
                windowTitle: winContext.title,
                ...(x !== undefined && y !== undefined
                  ? { coordinateSpace, x, y }
                  : {}),
              },
              question: `Allow Teyrin to scroll in "${winContext.title}"?`,
              revalidateBeforeExecute: async () =>
                linkedSignal.aborted
                  ? "Computer control was stopped before scrolling."
                  : undefined,
              toolCallId,
              toolName: "computer.scroll",
            };

            const outcome = await gate.run(
              request,
              async () => {
                const res = await manager.scroll(
                  {
                    deltaX,
                    deltaY,
                    ...(x !== undefined && y !== undefined
                      ? { coordinateSpace, x, y }
                      : {}),
                  },
                  linkedSignal,
                );
                if (res.uipiBlocked) {
                  return {
                    message: `Scroll blocked by Windows UIPI in "${res.window.title || winContext.title}": ${res.uipiWarning ?? "Target window is elevated."}`,
                  };
                }
                return {
                  message: `Scrolled (dx=${deltaX}, dy=${deltaY}) ${targetText} in "${res.window.title || winContext.title}".`,
                };
              },
              linkedSignal,
            );

            return stepResult(outcome, linkedSignal);
          } catch (error) {
            return toolError(error);
          }
        });
      },
    },

    ...buildComputerStepTools({
      gate,
      kind: COMPUTER_ACTION_KIND,
      manager,
      maxResultBytes,
      missingPermission: () => missingPermission("input"),
      offerDrag: offersMore,
      stepResult,
    }),
  ];
}
