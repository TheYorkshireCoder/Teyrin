import { randomUUID } from "node:crypto";

import type {
  AuthenticatedControlPlaneSessionV2,
  CanonicalScopeV2,
  ControlPlaneCapabilityV2,
} from "@teyrin/contracts" with { "resolution-mode": "import" };

const SESSION_TTL_MS = 8 * 60 * 60 * 1_000;

export class DesktopSessionAuthority {
  readonly #deviceId: string;
  readonly #processInstanceId = `process_${randomUUID()}`;
  #session?: AuthenticatedControlPlaneSessionV2;
  #workspaceEpoch?: number;

  public constructor(
    deviceId = "founder-desktop",
    private readonly now: () => Date = () => new Date(),
  ) {
    this.#deviceId = deviceId;
  }

  public issue(
    scope: CanonicalScopeV2,
    workspaceEpoch: number,
  ): AuthenticatedControlPlaneSessionV2 {
    if (!Number.isSafeInteger(workspaceEpoch) || workspaceEpoch < 1) {
      throw new TypeError("Workspace session epoch is invalid.");
    }
    const authenticatedAt = this.now();
    const session: AuthenticatedControlPlaneSessionV2 = {
      authenticatedAt: authenticatedAt.toISOString(),
      capabilities: [
        "action.approve",
        "action.read",
        "artifact.create",
        "artifact.read",
        "chat.stream",
        "developer.configure",
        "developer.read",
        "memory.read",
        "memory.write",
        "microsoft.configure",
        "microsoft.read",
        "preferences.write",
        "provider.configure",
        "schedule.configure",
        "schedule.read",
        "workspace.configure",
        "workspace.read",
      ],
      contractVersion: "2026-08-13.1",
      deviceId: this.#deviceId,
      expiresAt: new Date(
        authenticatedAt.getTime() + SESSION_TTL_MS,
      ).toISOString(),
      processInstanceId: this.#processInstanceId,
      sessionId: `desktop_${randomUUID()}`,
      scope,
      transport: "electron-ipc",
    };
    this.#session = session;
    this.#workspaceEpoch = workspaceEpoch;
    return session;
  }

  public require(
    capability: ControlPlaneCapabilityV2,
  ): AuthenticatedControlPlaneSessionV2 {
    const session = this.#session;
    if (!session) {
      throw new Error(
        "Authenticated desktop session is unavailable or expired.",
      );
    }
    if (!session.capabilities.includes(capability)) {
      throw new Error("Authenticated desktop capability is required.");
    }
    const renewedExpiresAt = Math.max(
      Date.parse(session.expiresAt),
      this.now().getTime() + SESSION_TTL_MS,
    );
    const renewed: AuthenticatedControlPlaneSessionV2 = {
      ...session,
      expiresAt: new Date(renewedExpiresAt).toISOString(),
    };
    this.#session = renewed;
    return renewed;
  }

  public revoke(): void {
    this.#session = undefined;
    this.#workspaceEpoch = undefined;
  }

  public requireWorkspaceEpoch(): number {
    this.require("workspace.read");
    if (this.#workspaceEpoch === undefined) {
      throw new Error("Authenticated workspace epoch is unavailable.");
    }
    return this.#workspaceEpoch;
  }

  public requireSameSession(
    sessionId: string,
    capability: ControlPlaneCapabilityV2,
  ): AuthenticatedControlPlaneSessionV2 {
    const session = this.require(capability);
    if (session.sessionId !== sessionId) {
      throw new Error("The active workspace changed before work could start.");
    }
    return session;
  }
}
