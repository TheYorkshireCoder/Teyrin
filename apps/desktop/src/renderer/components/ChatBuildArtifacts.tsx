import { useCallback, useEffect, useState } from "react";

import "./ChatBuildArtifacts.css";

/*
 * Build artifacts in the conversation.
 *
 * A completed build.run tool renders this card from Teyrin's structured artifact
 * index (not from model text): project, version, platform, size, commit,
 * checksum, signing, verification and a real save-as download control.
 */

export interface ChatBuildArtifactsProps {
  readonly profileId?: string;
}

function installGuidance(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".apk")) {
    return "Open the APK on an Android device to install it. Enable installing unknown apps for the app you open it from; Teyrin never installs it silently.";
  }
  if (lower.endsWith(".aab")) {
    return "This is an upload bundle for Google Play. It is not installable directly.";
  }
  if (lower.endsWith(".dmg")) {
    return "Open the DMG on macOS and drag Teyrin to Applications. The build is unsigned unless signing was configured.";
  }
  if (lower.endsWith(".ipa")) {
    return "Install through TestFlight or the App Store. A raw IPA needs Apple signing to install.";
  }
  if (lower.endsWith(".exe") || lower.endsWith(".msi")) {
    return "Run the installer on Windows. SmartScreen may warn about an unsigned build.";
  }
  if (lower.endsWith(".appimage") || lower.endsWith(".deb")) {
    return "Install the package for your Linux distribution.";
  }
  return "Download the artifact and follow the project's installation steps.";
}

export function ChatBuildArtifacts({ profileId }: ChatBuildArtifactsProps) {
  const bridge = window.teyrin?.buildRelease;
  const [artifacts, setArtifacts] = useState<
    readonly StoredBuildArtifactView[]
  >([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!bridge?.listArtifacts) return;
    try {
      const all = await bridge.listArtifacts();
      setArtifacts(
        all
          .filter(
            (stored) =>
              !profileId ||
              stored.artifact.profileId === profileId ||
              stored.artifact.profileId === undefined,
          )
          .slice(0, 3),
      );
    } catch {
      // A failed lookup simply renders no card; the tool result still explains.
    }
  }, [bridge, profileId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!bridge || artifacts.length === 0) return null;

  return (
    <div className="chat-build-artifacts" aria-label="Build artifacts">
      {artifacts.map((stored) => {
        const artifact = stored.artifact;
        const stages = artifact.verification.stages;
        const releaseReady = stages?.releaseEligible === true;
        return (
          <div
            className="chat-build-artifact"
            data-testid="chat-build-artifact"
            key={artifact.artifactId}
          >
            <div className="chat-build-artifact__head">
              <div>
                <strong>{artifact.fileName}</strong>
                <p>
                  {artifact.projectName} {artifact.version} (
                  {artifact.buildNumber}) · {artifact.platform} ·{" "}
                  {artifact.buildKind}
                </p>
              </div>
              <span
                className={
                  releaseReady
                    ? "chat-build-artifact__badge chat-build-artifact__badge--ready"
                    : "chat-build-artifact__badge"
                }
              >
                {releaseReady ? "Release ready" : "Verification partial"}
              </span>
            </div>
            <dl className="chat-build-artifact__facts">
              <div>
                <dt>Size</dt>
                <dd>{formatBytes(artifact.sizeBytes)}</dd>
              </div>
              <div>
                <dt>Commit</dt>
                <dd>{artifact.commitSha.slice(0, 12)}</dd>
              </div>
              <div>
                <dt>Signing</dt>
                <dd>{artifact.signingStatus}</dd>
              </div>
              <div>
                <dt>SHA-256</dt>
                <dd className="chat-build-artifact__hash">{artifact.sha256}</dd>
              </div>
            </dl>
            <p className="chat-build-artifact__guidance">
              {message ?? installGuidance(artifact.fileName)}
            </p>
            <button
              className="primary-button"
              disabled={busyId !== null}
              onClick={() => {
                setBusyId(artifact.artifactId);
                setMessage(null);
                void bridge
                  .downloadArtifact(artifact.artifactId)
                  .then((result) => {
                    setMessage(
                      result.status === "saved"
                        ? `Saved to ${result.path ?? "the chosen folder"}.`
                        : "Download cancelled.",
                    );
                  })
                  .catch((cause: unknown) => {
                    setMessage(
                      cause instanceof Error
                        ? cause.message
                        : "The download failed.",
                    );
                  })
                  .finally(() => setBusyId(null));
              }}
              type="button"
            >
              {busyId === artifact.artifactId
                ? "Saving…"
                : `Download ${artifact.fileName}`}
            </button>
          </div>
        );
      })}
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}
