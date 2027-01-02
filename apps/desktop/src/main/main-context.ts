import type { ChromeBridge } from "./browser-chrome-bridge.js";
import type { BrowserPane } from "./browser-pane.js";
import type { CodePagePreview } from "./code-page-preview.js";
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from "electron";

import type {
  ControlPlaneCapabilityV2,
  DesktopChatStreamEventV2,
  SourceCitation,
  WorkspaceMutationRequestV1,
} from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { ApprovalBrokerV1 } from "./approval-broker.js";
import type { CollabHostService } from "./collab-host.js";
import type { CompanionAuthStoreV1 } from "./companion-auth.js";
import type { CompanionServerV1 } from "./companion-server.js";
import type { DesktopSessionAuthority } from "./desktop-session.js";
import type { DeveloperDesktopRuntime } from "./developer-runtime.js";
import type {
  FounderChatExecutionV1,
  FounderChatStreamEventV1,
  FounderDesktopRuntime,
  FounderDocumentChatResult,
} from "./founder-runtime.js";
import type { GoogleDesktopRuntime } from "./google-runtime.js";
import type { MicrosoftDesktopRuntime } from "./microsoft-runtime.js";
import type { PhoneLinkStateV1 } from "./phone-link.js";
import type { PrivateVaultService } from "./private-vault.js";
import type { ProactiveHeartbeatService } from "./proactive-heartbeat.js";
import type { QuickCaptureManager } from "./quick-capture.js";
import type { DesktopScheduledTaskRuntime } from "./scheduled-task-runtime.js";
import type { SecureKeyEntryRequest } from "./secure-key-entry.js";
import type { SkillsStudioService } from "./skills-studio.js";
import type { DesktopVoiceRuntime } from "./voice-runtime.js";
import type { DesktopWorkspaceRuntime } from "./workspace-runtime.js";

export type DesktopChatDeltaEventV2 = Omit<
  DesktopChatStreamEventV2,
  "content" | "toolProgress" | "type"
> & {
  readonly content: string;
  readonly type: "chat.delta";
};

export type DesktopChatThinkingDeltaEventV1 = Extract<
  FounderChatStreamEventV1,
  { readonly type: "chat.thinking_delta" }
>;

export interface ActiveChatOperationV1 {
  readonly cancelCapability: string;
  readonly companionDeviceId?: string;
  readonly controller: AbortController;
  readonly execution: FounderChatExecutionV1;
  readonly isPrivate?: boolean;
  readonly sender?: WebContents;
  readonly senderId: number;
  readonly sessionId: string;
  readonly source: "companion" | "desktop";
  nextEventSequence: number;
  partialText: string;
  pendingReset?: boolean;
  previousEventDigest: string;
  sourceLocators: SourceCitation[];
}

export interface CompanionConfigSnapshotV1 {
  readonly enabled: boolean;
  readonly keepAwake: boolean;
  readonly linkEnabled: boolean;
  readonly port: number;
  readonly runInTray: boolean;
  readonly startWithWindows: boolean;
}

export interface CompanionStatusViewV1 {
  readonly connectedClients: number;
  readonly devices: ReturnType<CompanionAuthStoreV1["listDevices"]>;
  readonly enabled: boolean;
  readonly keepAwake: boolean;
  /** "unavailable" when this build has no hosted link. */
  readonly link: PhoneLinkStateV1 | "unavailable";
  readonly port: number;
  readonly runInTray: boolean;
  readonly running: boolean;
  readonly serverUrl: string | null;
  readonly startWithWindows: boolean;
  /** Set when only Windows can change that: a copy from the Microsoft Store. */
  readonly startsFromWindowsSettings?: true;
  readonly tailscaleDnsName: string | null;
  readonly tailscaleServeActive: boolean;
}

export interface CompanionPairingViewV1 {
  readonly expiresAt: string;
  readonly qrPath: string;
  readonly qrViewBoxSize: number;
  readonly serverUrl: string;
  readonly uri: string;
}

export interface MainIpcContext {
  readonly activeChatCompletions: Map<string, Promise<void>>;
  readonly activeChatOperations: Map<string, ActiveChatOperationV1>;
  readonly approvalBroker: ApprovalBrokerV1;
  readonly desktopSession: DesktopSessionAuthority;
  readonly highRiskAlwaysAllowSet: ReadonlySet<string>;

  readonly secureHandle: (
    channel: string,
    capability: ControlPlaneCapabilityV2,
    handler: (...arguments_: unknown[]) => unknown,
  ) => void;
  readonly secureHandleWithEvent: (
    channel: string,
    capability: ControlPlaneCapabilityV2,
    handler: (event: IpcMainInvokeEvent, ...arguments_: unknown[]) => unknown,
  ) => void;
  readonly assertTrustedQuickCaptureOrPrimarySender: (
    event: IpcMainInvokeEvent,
  ) => void;
  /**
   * Same capability check and dispatch as `secureHandle`, but the sender check
   * also accepts the quick-capture overlay window. Use only for channels the
   * overlay legitimately calls, so no handler bypasses the shared wrapper.
   */
  readonly secureHandleQuickCapture: (
    channel: string,
    capability: ControlPlaneCapabilityV2,
    handler: (event: IpcMainInvokeEvent, ...arguments_: unknown[]) => unknown,
  ) => void;

  readonly getBrowserPane: () => BrowserPane;
  readonly getCodePagePreview: () => CodePagePreview;
  readonly getChromeBridge: () => ChromeBridge;
  readonly getPrimaryWindow: () => BrowserWindow | undefined;
  readonly getFounderRuntime: () => FounderDesktopRuntime | undefined;
  readonly getWorkspaceRuntime: () => DesktopWorkspaceRuntime | undefined;
  readonly getDeveloperRuntime: () => DeveloperDesktopRuntime | undefined;
  readonly getGoogleRuntime: () => GoogleDesktopRuntime | undefined;
  readonly getMicrosoftRuntime: () => MicrosoftDesktopRuntime | undefined;
  readonly getCompanionServer: () => CompanionServerV1 | undefined;
  readonly getProactiveHeartbeat: () => ProactiveHeartbeatService | undefined;
  readonly isEmergencyStopShortcutRegistered: () => boolean;

  readonly requireFounderRuntime: () => FounderDesktopRuntime;
  readonly requireWorkspaceRuntime: () => DesktopWorkspaceRuntime;
  readonly requireMicrosoftRuntime: () => MicrosoftDesktopRuntime;
  readonly requireDeveloperRuntime: () => DeveloperDesktopRuntime;
  readonly requireGoogleRuntime: () => GoogleDesktopRuntime;
  readonly requireScheduledTaskRuntime: () => DesktopScheduledTaskRuntime;
  readonly requireSkillsStudio: () => SkillsStudioService;
  readonly requireQuickCaptureManager: () => QuickCaptureManager;
  readonly requireProactiveHeartbeat: () => ProactiveHeartbeatService;
  readonly requireCollabHost: () => CollabHostService;
  readonly requirePrivateVault: () => PrivateVaultService;
  readonly requireVoiceRuntime: () => DesktopVoiceRuntime;
  readonly requireCompanionAuthStore: () => Promise<CompanionAuthStoreV1>;

  readonly requireNativeConfirmation: (
    title: string,
    message: string,
  ) => Promise<void>;
  readonly openSecureKeyEntry: (
    request: SecureKeyEntryRequest,
    configure: (apiKey: string) => Promise<unknown>,
  ) => Promise<unknown>;
  readonly trackWorkspaceOperation: (result: unknown) => unknown;
  readonly isCurrentSession: (sessionId: string) => boolean;
  readonly enqueueWorkspaceSwitch: (
    request: WorkspaceMutationRequestV1,
  ) => Promise<unknown>;
  readonly enqueueProjectSwitch: (mutate: () => unknown) => Promise<unknown>;
  readonly applyPrimaryWindowTitleBarTheme: (options?: {
    readonly color?: string;
    readonly height?: number;
    readonly preference?: "dark" | "light" | "system";
    readonly symbolColor?: string;
  }) => unknown;
  readonly notifyDesktopConversationsChanged: (event: {
    readonly conversationId: string;
    readonly runId: string;
    readonly status?: string;
    readonly type: "chat_finished" | "chat_started";
  }) => void;
  readonly launchFounderChatOperation: (
    event: IpcMainInvokeEvent,
    chatInput: { readonly conversationId: string },
    execution: FounderChatExecutionV1,
    reconciledDocument?: FounderDocumentChatResult,
  ) => Promise<FounderChatExecutionV1 & { readonly cancelCapability: string }>;
  readonly cancelChatOperation: (operation: ActiveChatOperationV1) => boolean;
  readonly syncCompanionLifecycle: (
    overrideConfig?: CompanionConfigSnapshotV1,
  ) => Promise<void>;
  readonly getCompanionStatusView: () => Promise<CompanionStatusViewV1>;
  readonly createCompanionPairingSession: (
    optionsOrAsLink?:
      | boolean
      | {
          readonly asLink?: boolean;
          readonly includeCloudHandoff?: boolean;
        },
  ) => Promise<CompanionPairingViewV1>;
}
