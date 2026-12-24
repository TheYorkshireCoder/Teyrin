import { useCallback, useEffect, useMemo, useState } from "react";

import "./BuildReleasePanel.css";

/*
 * Builds & releases, shown under Automations.
 *
 * Everything here goes through the authenticated `window.teyrin.buildRelease`
 * bridge. The panel never sees a credential: it only shows whether a store key
 * is connected. Running a build or uploading a release asks the main process,
 * which shows its own native confirmation with the exact project, version,
 * commit, commands and cost. Build progress arrives as live main-process events,
 * so a long build can be watched and cancelled.
 */

interface DiscoveryView {
  readonly guidance?: readonly {
    readonly action: string;
    readonly code: string;
    readonly detail: string;
    readonly severity: "blocking" | "warning";
  }[];
  readonly projectId?: string;
  readonly projectName: string;
  readonly toolchain: {
    readonly framework: string;
    readonly packageManager: string;
    readonly buildScripts?: readonly {
      readonly command: string;
      readonly name: string;
    }[];
    readonly applications?: readonly {
      readonly buildCommands: readonly string[];
      readonly framework: string;
      readonly id: string;
      readonly name: string;
      readonly path: string;
      readonly platforms: readonly string[];
      readonly testCommands: readonly string[];
    }[];
    readonly targetPlatforms: readonly string[];
    readonly warnings: readonly string[];
  };
  readonly workspaceId: string;
  readonly workspaceName: string;
}

interface PlanView {
  readonly artifactPatterns: readonly string[];
  readonly blockers: readonly {
    readonly code: string;
    readonly detail: string;
  }[];
  readonly environment: string;
  readonly estimatedCostUsdCents: number;
  readonly planId: string;
  readonly rationale: readonly string[];
  readonly steps: readonly {
    readonly command: string;
    readonly label: string;
  }[];
}

const PLATFORMS: readonly BuildPlatformView[] = [
  "android",
  "ios",
  "linux",
  "macos",
  "web",
  "windows",
];
const KINDS: readonly BuildKindView[] = [
  "debug",
  "preview",
  "release",
  "production",
  "test",
];
const ENVIRONMENTS = [
  "local",
  "remote_eas",
  "github_actions",
  "store_ci",
] as const;
const DESTINATION_KINDS = [
  "google_play",
  "testflight",
  "app_store_connect",
  "github_release",
  "web",
  "custom",
] as const;

export function BuildReleasePanel() {
  const bridge = window.teyrin?.buildRelease;
  const [snapshot, setSnapshot] = useState<BuildReleaseSnapshotView | null>(
    null,
  );
  const [workspaceId, setWorkspaceId] = useState("");
  const [profileId, setProfileId] = useState("");
  const [platform, setPlatform] = useState<BuildPlatformView>("android");
  const [kind, setKind] = useState<BuildKindView>("release");
  const [destinationId, setDestinationId] = useState("");
  const [track, setTrack] = useState("");
  const [version, setVersion] = useState("");
  const [discovery, setDiscovery] = useState<DiscoveryView | null>(null);
  const [applicationPath, setApplicationPath] = useState("");
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [approval, setApproval] = useState<ReleaseApprovalView | null>(null);
  const [approvalPurpose, setApprovalPurpose] = useState<"publish" | "upload">(
    "upload",
  );
  const [rolloutPercentage, setRolloutPercentage] = useState(100);
  const [editing, setEditing] = useState<ReleaseProfileView | null>(null);
  const [progress, setProgress] = useState<BuildProgressEventView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [googleEmail, setGoogleEmail] = useState("");
  const [appleIssuer, setAppleIssuer] = useState("");
  const [appleKeyId, setAppleKeyId] = useState("");
  const [regulatory, setRegulatory] = useState<Partial<RegulatoryAnswersView>>(
    {},
  );
  const [readiness, setReadiness] = useState<ReleaseReadinessView | null>(null);
  const [screenshots, setScreenshots] = useState<
    readonly {
      fileName: string;
      height: number;
      relativePath: string;
      valid: boolean;
      reason?: string;
      width: number;
    }[]
  >([]);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      const next = await bridge.snapshot();
      setSnapshot(next);
      setError("");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not load builds.",
      );
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!bridge?.onProgress) return;
    return bridge.onProgress((event) => setProgress(event));
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.onOperation) return;
    return bridge.onOperation((operation) => {
      setSnapshot((current) => {
        if (!current) return current;
        const operations = current.operations ?? [];
        const exists = operations.some(
          (candidate) => candidate.operationId === operation.operationId,
        );
        return {
          ...current,
          operations: exists
            ? operations.map((candidate) =>
                candidate.operationId === operation.operationId
                  ? operation
                  : candidate,
              )
            : [operation, ...operations],
        };
      });
    });
  }, [bridge]);

  const profiles = snapshot?.profiles ?? [];
  const selectedProfile = useMemo(
    () => profiles.find((candidate) => candidate.profileId === profileId),
    [profileId, profiles],
  );
  const destinations = selectedProfile?.destinations ?? [];
  const selectedDestination = destinations.find(
    (candidate) => candidate.id === destinationId,
  );

  useEffect(() => {
    if (!bridge?.getRegulatoryAnswers || !selectedProfile?.projectId) return;
    void bridge
      .getRegulatoryAnswers(selectedProfile.projectId)
      .then((answers) =>
        setRegulatory(answers ?? { projectId: selectedProfile.projectId }),
      )
      .catch(() => undefined);
  }, [bridge, selectedProfile?.projectId]);

  useEffect(() => {
    if (destinations.length === 0) {
      setDestinationId("");
      return;
    }
    if (!destinations.some((candidate) => candidate.id === destinationId)) {
      setDestinationId(destinations[0]!.id);
    }
  }, [destinationId, destinations]);

  const run = useCallback(async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That action failed.");
    } finally {
      setBusy(false);
    }
  }, []);

  if (!bridge) {
    return (
      <section className="build-release" data-testid="build-release-panel">
        <p className="build-release__note">
          Build and release management is unavailable in this build.
        </p>
      </section>
    );
  }

  const inspect = () =>
    run(async () => {
      if (!workspaceId) throw new Error("Choose a project folder first.");
      const result = (await bridge.discover(workspaceId)) as DiscoveryView;
      setDiscovery(result);
      setApplicationPath(result.toolchain.applications?.[0]?.path ?? "");
      setNotice(`Inspected ${result.projectName}.`);
    });

  const createProfile = () =>
    run(async () => {
      if (!discovery) throw new Error("Inspect the project first.");
      const application = discovery.toolchain.applications?.find(
        (candidate) => candidate.path === applicationPath,
      );
      const profile = await bridge.createProfile({
        ...(applicationPath ? { applicationPath } : {}),
        projectId: discovery.projectId ?? `project_${discovery.workspaceId}`,
        projectName: application?.name ?? discovery.projectName,
        workspaceId: discovery.workspaceId,
      });
      setProfileId(profile.profileId);
      setEditing(profile);
      await refresh();
      setNotice(
        `Saved the release profile for ${profile.projectName}. Review its build command and artifact location before building.`,
      );
    });

  const buildPlan = () =>
    run(async () => {
      if (!profileId) throw new Error("Choose a release profile.");
      if (!workspaceId) throw new Error("Choose a project folder first.");
      const result = (await bridge.plan({
        profileId,
        request: {
          kind,
          platform,
          ...(version ? { version } : {}),
        },
        workspaceId,
      })) as PlanView;
      setPlan(result);
    });

  const startBuild = () =>
    run(async () => {
      if (!profileId) throw new Error("Choose a release profile.");
      if (!workspaceId) throw new Error("Choose a project folder first.");
      setProgress(null);
      const result = await bridge.startBuild({
        ...(destinationId ? { destinationId } : {}),
        profileId,
        request: {
          kind,
          platform,
          ...(version ? { version } : {}),
        },
        ...(track ? { track } : {}),
        workspaceId,
      });
      await refresh();
      setNotice(result.detail);
    });

  const prepare = (runId: string, purpose: "publish" | "upload" = "upload") =>
    run(async () => {
      const result = await bridge.prepareRelease(
        runId,
        purpose,
        purpose === "publish" ? rolloutPercentage : undefined,
      );
      setApproval(result);
      setApprovalPurpose(purpose);
      setNotice(
        purpose === "publish"
          ? "Review the exact release details and proposed notes, then approve the submission."
          : "Review the exact release details, then approve the upload.",
      );
    });

  const saveEdited = (profile: ReleaseProfileView) =>
    run(async () => {
      await bridge.saveProfile(profile);
      setEditing(null);
      await refresh();
      setNotice(`Updated the release profile for ${profile.projectName}.`);
    });

  const active =
    progress?.type === "build.started" || progress?.type === "build.step"
      ? progress
      : undefined;
  const currentStep = progress?.type === "build.step" ? progress : undefined;

  return (
    <section className="build-release" data-testid="build-release-panel">
      <header className="build-release__header">
        <div>
          <h2 className="build-release__title">Builds &amp; releases</h2>
          <p className="build-release__subtitle">
            Discover a project, build it with its own commands, edit its release
            profile once, and take the exact checksummed artifact to Google
            Play, TestFlight or your own web deployment. Uploading, submitting
            and publishing stay separate.
          </p>
        </div>
        <button
          className="secondary-button"
          disabled={busy}
          onClick={() => void refresh()}
        >
          Refresh
        </button>
      </header>

      {error && (
        <p className="build-release__note build-release__note--error">
          {error}
        </p>
      )}
      {notice && <p className="build-release__note">{notice}</p>}

      {active && (
        <div className="build-release__progress" data-testid="build-progress">
          <div className="build-release__progress-head">
            <strong>Building</strong>
            <span>
              {currentStep
                ? `${currentStep.index + 1}. ${currentStep.label}: ${currentStep.status}`
                : "Starting…"}
            </span>
            {currentStep?.status === "running" && (
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await bridge.cancelBuild(currentStep.buildId);
                    setNotice("Stopping the build…");
                  })
                }
              >
                Stop build
              </button>
            )}
          </div>
          {progress?.type === "build.started" && (
            <ol className="build-release__progress-steps">
              {progress.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
        </div>
      )}

      {progress?.type === "build.finished" && (
        <p
          className={
            progress.status === "succeeded"
              ? "build-release__note"
              : "build-release__note build-release__note--error"
          }
        >
          {progress.detail}
        </p>
      )}

      {(snapshot?.operations ?? [])
        .filter(
          (operation) =>
            !["cancelled", "failed", "interrupted", "succeeded"].includes(
              operation.status,
            ),
        )
        .map((operation) => (
          <div className="build-release__progress" key={operation.operationId}>
            <div className="build-release__progress-head">
              <strong>
                {operation.environment === "remote_eas"
                  ? "Remote EAS build"
                  : "Build"}{" "}
                · {operation.version} ({operation.buildNumber})
              </strong>
              <span>
                {operation.stepIndex}/{operation.stepCount} ·{" "}
                {operation.stepLabel} · {operation.status}
              </span>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await bridge.cancelOperation(operation.operationId);
                    await refresh();
                  })
                }
              >
                Cancel build
              </button>
            </div>
            <p className="build-release__hint">{operation.detail}</p>
            {operation.remoteBuildId && (
              <p className="build-release__hint">
                EAS build id: {operation.remoteBuildId}
              </p>
            )}
          </div>
        ))}

      <div className="build-release__grid">
        <div className="build-release__card">
          <h3 className="build-release__card-title">Project</h3>
          <label className="build-release__label">
            Project folder
            <select
              className="build-release__input"
              onChange={(event) => {
                setWorkspaceId(event.target.value);
                setDiscovery(null);
              }}
              value={workspaceId}
            >
              <option value="">Choose a folder…</option>
              {(snapshot?.workspaces ?? []).map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                  {workspace.hostCapable ? "" : " — sandbox only"}
                </option>
              ))}
            </select>
          </label>
          <p className="build-release__hint">
            Builds run in the selected project folder, in its sandbox or on this
            computer. Sandboxed outputs are exported back before storage.
          </p>
          <button
            className="secondary-button"
            disabled={busy || !workspaceId}
            onClick={() => void inspect()}
          >
            Inspect project
          </button>
          {discovery && (
            <div className="build-release__discovery">
              <p>
                <strong>{discovery.projectName}</strong> ·{" "}
                {discovery.toolchain.framework} ·{" "}
                {discovery.toolchain.packageManager} ·{" "}
                {discovery.toolchain.targetPlatforms.join(", ") ||
                  "no platforms"}
              </p>
              {(discovery.toolchain.applications?.length ?? 0) > 0 && (
                <label className="build-release__label">
                  Application in this repository
                  <select
                    className="build-release__input"
                    onChange={(event) => setApplicationPath(event.target.value)}
                    value={applicationPath}
                  >
                    {discovery.toolchain.applications?.map((application) => (
                      <option key={application.id} value={application.path}>
                        {application.name} · {application.framework} ·{" "}
                        {application.path}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {(discovery.toolchain.buildScripts ?? []).length > 0 && (
                <ul>
                  {(discovery.toolchain.buildScripts ?? []).map((script) => (
                    <li key={script.name}>
                      <code>{script.command}</code>
                    </li>
                  ))}
                </ul>
              )}
              {discovery.toolchain.warnings.map((warning) => (
                <p className="build-release__hint" key={warning}>
                  {warning}
                </p>
              ))}
              {(discovery.guidance ?? []).map((item) => (
                <p
                  className={
                    item.severity === "blocking"
                      ? "build-release__hint build-release__hint--blocking"
                      : "build-release__hint"
                  }
                  key={item.code + item.action}
                >
                  {item.action} {item.detail}
                </p>
              ))}
              <button
                className="primary-button"
                disabled={busy}
                onClick={() => void createProfile()}
              >
                Create release profile
              </button>
            </div>
          )}
        </div>

        <div className="build-release__card">
          <h3 className="build-release__card-title">Build</h3>
          <label className="build-release__label">
            Release profile
            <select
              className="build-release__input"
              onChange={(event) => {
                setProfileId(event.target.value);
                setPlan(null);
              }}
              value={profileId}
            >
              <option value="">Choose a profile…</option>
              {profiles.map((profile) => (
                <option key={profile.profileId} value={profile.profileId}>
                  {profile.projectName} (revision {profile.revision})
                </option>
              ))}
            </select>
          </label>
          {selectedProfile && (
            <div className="build-release__row">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => setEditing(selectedProfile)}
              >
                Edit profile
              </button>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    setScreenshots(
                      await bridge.listScreenshots(selectedProfile.profileId),
                    );
                  })
                }
              >
                Inspect screenshots
              </button>
            </div>
          )}
          <div className="build-release__row">
            <label className="build-release__label">
              Platform
              <select
                className="build-release__input"
                onChange={(event) =>
                  setPlatform(event.target.value as BuildPlatformView)
                }
                value={platform}
              >
                {(selectedProfile?.platforms ?? ["android", "ios", "web"]).map(
                  (item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ),
                )}
              </select>
            </label>
            <label className="build-release__label">
              Build type
              <select
                className="build-release__input"
                onChange={(event) =>
                  setKind(event.target.value as BuildKindView)
                }
                value={kind}
              >
                {KINDS.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className="build-release__label">
            Version (optional)
            <input
              className="build-release__input"
              onChange={(event) => setVersion(event.target.value)}
              placeholder="Read from the project"
              value={version}
            />
          </label>
          <label className="build-release__label">
            Release destination (optional)
            <select
              className="build-release__input"
              onChange={(event) => {
                setDestinationId(event.target.value);
                const destination = destinations.find(
                  (candidate) => candidate.id === event.target.value,
                );
                setTrack(destination?.defaultTrack ?? "");
              }}
              value={destinationId}
            >
              <option value="">Build only</option>
              {destinations.map((destination) => (
                <option key={destination.id} value={destination.id}>
                  {destination.displayName}
                  {destination.defaultTrack
                    ? ` · ${destination.defaultTrack}`
                    : ""}
                </option>
              ))}
            </select>
          </label>
          {selectedDestination?.defaultTrack && (
            <label className="build-release__label">
              Track
              <input
                className="build-release__input"
                onChange={(event) => setTrack(event.target.value)}
                value={track}
              />
            </label>
          )}
          <label className="build-release__label">
            Production rollout on submission (1–100%)
            <input
              className="build-release__input"
              max={100}
              min={1}
              onChange={(event) =>
                setRolloutPercentage(
                  Math.max(1, Math.min(100, Number(event.target.value))),
                )
              }
              type="number"
              value={rolloutPercentage}
            />
          </label>
          <div className="build-release__row">
            <button
              className="secondary-button"
              disabled={busy || !profileId || !workspaceId}
              onClick={() => void buildPlan()}
            >
              Plan
            </button>
            <button
              className="primary-button"
              disabled={busy || !profileId || !workspaceId}
              onClick={() => void startBuild()}
            >
              Build
            </button>
          </div>
          {plan && (
            <div className="build-release__plan">
              <p>
                {plan.environment} · $
                {(plan.estimatedCostUsdCents / 100).toFixed(2)} estimated
              </p>
              <ul>
                {plan.steps.map((step) => (
                  <li key={step.command}>
                    <code>{step.command}</code>
                  </li>
                ))}
              </ul>
              {plan.rationale.map((line) => (
                <p className="build-release__hint" key={line}>
                  {line}
                </p>
              ))}
              {plan.blockers.map((blocker) => (
                <p
                  className="build-release__hint build-release__hint--blocking"
                  key={blocker.detail}
                >
                  {blocker.detail}
                </p>
              ))}
            </div>
          )}
        </div>
      </div>

      {screenshots.length > 0 && (
        <div className="build-release__card">
          <h3 className="build-release__card-title">Screenshots</h3>
          <ul className="build-release__discovery">
            {screenshots.map((screenshot) => (
              <li key={screenshot.relativePath}>
                <strong>{screenshot.valid ? "valid" : "invalid"}</strong> ·{" "}
                {screenshot.relativePath} · {screenshot.width}×
                {screenshot.height}
                {screenshot.reason ? ` · ${screenshot.reason}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}

      {editing && (
        <ProfileEditor
          busy={busy}
          onCancel={() => setEditing(null)}
          onSave={(profile) => void saveEdited(profile)}
          profile={editing}
        />
      )}

      <div className="build-release__card">
        <h3 className="build-release__card-title">Artifacts</h3>
        {(snapshot?.builds ?? []).length === 0 ? (
          <p className="build-release__hint">No build artifacts yet.</p>
        ) : (
          <div className="build-release__artifacts">
            {(snapshot?.builds ?? []).map((stored) => (
              <div
                className="build-release__artifact"
                key={stored.artifact.artifactId}
              >
                <div>
                  <strong>
                    {stored.artifact.projectName} {stored.artifact.version} (
                    {stored.artifact.buildNumber})
                  </strong>
                  <p className="build-release__hint">
                    {stored.artifact.platform} · {stored.artifact.buildKind} ·{" "}
                    {formatBytes(stored.artifact.sizeBytes)} ·{" "}
                    {stored.artifact.signingStatus} · commit{" "}
                    {stored.artifact.commitSha.slice(0, 12)}
                  </p>
                  <p className="build-release__hash">
                    SHA-256 {stored.artifact.sha256}
                  </p>
                </div>
                <div className="build-release__artifact-actions">
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.downloadArtifact(
                          stored.artifact.artifactId,
                        );
                      })
                    }
                  >
                    Download
                  </button>
                  <button
                    className="secondary-button"
                    disabled={
                      busy || !selectedProfile || destinations.length === 0
                    }
                    onClick={() =>
                      void run(async () => {
                        if (!selectedProfile)
                          throw new Error("Choose a profile.");
                        const created = await bridge.createRelease({
                          artifactId: stored.artifact.artifactId,
                          destinationId: destinationId || destinations[0]!.id,
                          profileId: selectedProfile.profileId,
                          ...(track ? { track } : {}),
                        });
                        await refresh();
                        await prepare(created.runId, "upload");
                      })
                    }
                  >
                    Prepare release
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        setReadiness(
                          await bridge.releaseReadiness(
                            stored.artifact.artifactId,
                          ),
                        );
                      })
                    }
                  >
                    Readiness
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.deleteArtifact(stored.artifact.artifactId);
                        await refresh();
                        setNotice("Removed the stored build artifact.");
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {approval && (
        <div className="build-release__card build-release__card--approval">
          <h3 className="build-release__card-title">
            {approvalPurpose === "publish"
              ? "Approve submission"
              : "Approve upload"}
          </h3>
          <dl className="build-release__fields">
            {approval.fields.map((field) => (
              <div key={field.label}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
          <p className="build-release__hint">
            {approvalPurpose === "publish"
              ? "This submits the exact release above. It is not live until the store approves and publishes it."
              : "Uploading is not submitting for review and is not a production release. Publishing needs its own approval."}
          </p>
          <div className="build-release__row">
            <button
              className="primary-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (approvalPurpose === "publish") {
                    await bridge.publishRelease({
                      digest: approval.approvalDigest,
                      runId: approval.run.runId,
                    });
                  } else {
                    await bridge.approveRelease({
                      digest: approval.approvalDigest,
                      runId: approval.run.runId,
                    });
                  }
                  setApproval(null);
                  await refresh();
                  setNotice(
                    approvalPurpose === "publish"
                      ? "Submitted. The store will report review and publication separately."
                      : "Upload finished. Check the store status for processing.",
                  );
                })
              }
            >
              {approvalPurpose === "publish"
                ? "Approve submission"
                : "Approve upload"}
            </button>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => setApproval(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      <div className="build-release__card">
        <h3 className="build-release__card-title">Releases</h3>
        {(snapshot?.runs ?? []).length === 0 ? (
          <p className="build-release__hint">No release runs yet.</p>
        ) : (
          <div className="build-release__releases">
            {(snapshot?.runs ?? []).map((item) => (
              <div className="build-release__release" key={item.runId}>
                <div>
                  <strong>
                    {item.version} ({item.buildNumber}) → {item.destinationId}
                    {item.track ? ` · ${item.track}` : ""}
                  </strong>
                  <p className="build-release__hint">
                    {item.stage} · commit {item.commitSha.slice(0, 12)} ·
                    attempt {item.attempt}
                  </p>
                  <p className="build-release__hint">
                    {item.history.at(-1)?.evidence.detail}
                  </p>
                </div>
                <div className="build-release__artifact-actions">
                  {item.stage === "verified" && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void prepare(item.runId, "upload")}
                    >
                      Prepare upload
                    </button>
                  )}
                  {item.stage === "ready_for_submission" && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => void prepare(item.runId, "publish")}
                    >
                      Prepare submission
                    </button>
                  )}
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.pollRelease(item.runId);
                        await refresh();
                      })
                    }
                  >
                    Check store
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.retryRelease(item.runId);
                        await refresh();
                      })
                    }
                  >
                    Retry
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        await bridge.cancelRelease(item.runId);
                        await refresh();
                      })
                    }
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {readiness && (
        <div className="build-release__card">
          <h3 className="build-release__card-title">
            Release readiness {readiness.ready ? "· ready" : "· not ready"}
          </h3>
          <ul className="build-release__discovery">
            {readiness.checks.map((check) => (
              <li key={check.code}>
                <strong>{check.status}</strong> · {check.detail}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="build-release__card">
        <h3 className="build-release__card-title">
          Regulatory answers (owner-confirmed)
        </h3>
        <p className="build-release__hint">
          Teyrin never invents privacy, data-safety, age-rating, export,
          encryption, advertising or content-rights answers. These are used to
          pause store submission until you confirm them.
        </p>
        <label className="build-release__label">
          Privacy policy URL
          <input
            className="build-release__input"
            onChange={(event) =>
              setRegulatory((current) => ({
                ...current,
                privacyPolicyUrl: event.target.value || undefined,
              }))
            }
            value={regulatory.privacyPolicyUrl ?? ""}
          />
        </label>
        <div className="build-release__grid">
          <label className="build-release__label">
            Age rating
            <input
              className="build-release__input"
              onChange={(event) =>
                setRegulatory((current) => ({
                  ...current,
                  ageRating: event.target.value || undefined,
                }))
              }
              placeholder="e.g. 12+"
              value={regulatory.ageRating ?? ""}
            />
          </label>
          <label className="build-release__label">
            Encryption / export declaration
            <select
              className="build-release__input"
              onChange={(event) =>
                setRegulatory((current) => ({
                  ...current,
                  encryptionDeclaration: event.target.value
                    ? (event.target
                        .value as RegulatoryAnswersView["encryptionDeclaration"])
                    : undefined,
                }))
              }
              value={regulatory.encryptionDeclaration ?? ""}
            >
              <option value="">Not answered</option>
              <option value="not_encrypted">Does not use encryption</option>
              <option value="uses_encryption">Uses encryption</option>
              <option value="exempt">Exempt</option>
            </select>
          </label>
        </div>
        <div className="build-release__checks">
          {(
            [
              ["dataSafetyConfirmed", "I completed the data safety form"],
              ["exportComplianceConfirmed", "I confirm export compliance"],
              ["advertisingConfirmed", "I confirm advertising declarations"],
              ["contentRightsConfirmed", "I confirm content rights"],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              <input
                checked={regulatory[key] === true}
                onChange={(event) =>
                  setRegulatory((current) => ({
                    ...current,
                    [key]: event.target.checked,
                  }))
                }
                type="checkbox"
              />
              {label}
            </label>
          ))}
        </div>
        <button
          className="secondary-button"
          disabled={busy || !selectedProfile?.projectId}
          onClick={() =>
            void run(async () => {
              if (!selectedProfile?.projectId) return;
              const complete =
                Boolean(regulatory.privacyPolicyUrl) &&
                Boolean(regulatory.ageRating) &&
                Boolean(regulatory.encryptionDeclaration) &&
                regulatory.dataSafetyConfirmed === true &&
                regulatory.exportComplianceConfirmed === true &&
                regulatory.advertisingConfirmed === true &&
                regulatory.contentRightsConfirmed === true;
              await bridge.saveRegulatoryAnswers({
                ...regulatory,
                projectId: selectedProfile.projectId,
                ...(complete ? { confirmedAt: new Date().toISOString() } : {}),
              });
              setNotice(
                complete
                  ? "Regulatory answers saved and confirmed."
                  : "Regulatory draft saved; submission stays paused until every answer is confirmed.",
              );
            })
          }
        >
          Save regulatory answers
        </button>
      </div>

      <div className="build-release__card">
        <h3 className="build-release__card-title">Store credentials</h3>
        <p className="build-release__hint">
          Google Play:{" "}
          {snapshot?.credentials.googlePlay.configured
            ? "connected"
            : "not connected"}
          {snapshot?.credentials.googlePlay.clientEmail
            ? ` (${snapshot.credentials.googlePlay.clientEmail})`
            : ""}
          . App Store Connect:{" "}
          {snapshot?.credentials.appStoreConnect.configured
            ? "connected"
            : "not connected"}
          . Keys are encrypted by the operating system and never shown to a
          model.
        </p>
        <div className="build-release__grid">
          <div>
            <h4 className="build-release__card-title">
              Google Play service account
            </h4>
            <label className="build-release__label">
              Client email (optional for JSON key files)
              <input
                className="build-release__input"
                onChange={(event) => setGoogleEmail(event.target.value)}
                placeholder="service-account@project.iam.gserviceaccount.com"
                value={googleEmail}
              />
            </label>
            <p className="build-release__hint">
              Choose your Google Play service account JSON or PEM file in the
              native file picker. The private key stays in main storage and
              never enters this window.
            </p>
            <div className="build-release__row">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await bridge.saveCredential({
                      ...(googleEmail.trim()
                        ? { clientEmail: googleEmail.trim() }
                        : {}),
                      provider: "google_play",
                    });
                    if (
                      result &&
                      typeof result === "object" &&
                      "cancelled" in result &&
                      result.cancelled
                    ) {
                      setNotice("Google Play key selection cancelled.");
                      return;
                    }
                    await refresh();
                    setNotice("Google Play key saved.");
                  })
                }
              >
                Choose key file &amp; connect
              </button>
              <button
                className="secondary-button"
                disabled={busy || !snapshot?.credentials.googlePlay.configured}
                onClick={() =>
                  void run(async () => {
                    await bridge.removeCredential("google_play");
                    await refresh();
                    setNotice("Google Play key removed.");
                  })
                }
              >
                Disconnect
              </button>
            </div>
          </div>
          <div>
            <h4 className="build-release__card-title">
              App Store Connect API key
            </h4>
            <label className="build-release__label">
              Issuer id
              <input
                className="build-release__input"
                onChange={(event) => setAppleIssuer(event.target.value)}
                value={appleIssuer}
              />
            </label>
            <label className="build-release__label">
              Key id
              <input
                className="build-release__input"
                onChange={(event) => setAppleKeyId(event.target.value)}
                value={appleKeyId}
              />
            </label>
            <p className="build-release__hint">
              Choose your Apple .p8 API key file in the native file picker. The
              private key stays in main storage and never enters this window.
            </p>
            <div className="build-release__row">
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await bridge.saveCredential({
                      issuerId: appleIssuer,
                      keyId: appleKeyId,
                      provider: "app_store_connect",
                    });
                    if (
                      result &&
                      typeof result === "object" &&
                      "cancelled" in result &&
                      result.cancelled
                    ) {
                      setNotice("App Store Connect key selection cancelled.");
                      return;
                    }
                    await refresh();
                    setNotice("App Store Connect key saved.");
                  })
                }
              >
                Choose .p8 key file &amp; connect
              </button>
              <button
                className="secondary-button"
                disabled={
                  busy || !snapshot?.credentials.appStoreConnect.configured
                }
                onClick={() =>
                  void run(async () => {
                    await bridge.removeCredential("app_store_connect");
                    await refresh();
                    setNotice("App Store Connect key removed.");
                  })
                }
              >
                Disconnect
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------- */
/* Profile editor                                                            */
/* ------------------------------------------------------------------------- */

function ProfileEditor({
  busy,
  onCancel,
  onSave,
  profile,
}: {
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onSave: (profile: ReleaseProfileView) => void;
  readonly profile: ReleaseProfileView;
}) {
  const [draft, setDraft] = useState<ReleaseProfileView>(profile);
  const update = (patch: Partial<ReleaseProfileView>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateBuild = (
    index: number,
    patch: Partial<ReleaseProfileView["buildProfiles"][number]>,
  ) =>
    update({
      buildProfiles: draft.buildProfiles.map((build, position) =>
        position === index ? { ...build, ...patch } : build,
      ),
    });
  const updateDestination = (
    index: number,
    patch: Partial<ReleaseProfileView["destinations"][number]>,
  ) =>
    update({
      destinations: draft.destinations.map((destination, position) =>
        position === index ? { ...destination, ...patch } : destination,
      ),
    });

  return (
    <div
      className="build-release__card build-release__editor"
      data-testid="profile-editor"
    >
      <div className="build-release__progress-head">
        <h3 className="build-release__card-title">
          Edit profile · {draft.projectName}
        </h3>
        <span className="build-release__hint">revision {draft.revision}</span>
      </div>

      <label className="build-release__label">
        Project name
        <input
          className="build-release__input"
          onChange={(event) => update({ projectName: event.target.value })}
          value={draft.projectName}
        />
      </label>

      <fieldset className="build-release__fieldset">
        <legend>Platforms</legend>
        <div className="build-release__checks">
          {PLATFORMS.map((item) => (
            <label key={item}>
              <input
                checked={draft.platforms.includes(item)}
                onChange={(event) =>
                  update({
                    platforms: event.target.checked
                      ? [...draft.platforms, item]
                      : draft.platforms.filter((platform) => platform !== item),
                  })
                }
                type="checkbox"
              />
              {item}
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="build-release__fieldset">
        <legend>Application identifiers</legend>
        <div className="build-release__grid">
          <label className="build-release__label">
            Android application id
            <input
              className="build-release__input"
              onChange={(event) =>
                update({
                  appIdentifiers: {
                    ...draft.appIdentifiers,
                    androidApplicationId: event.target.value || undefined,
                  },
                })
              }
              value={draft.appIdentifiers.androidApplicationId ?? ""}
            />
          </label>
          <label className="build-release__label">
            iOS bundle identifier
            <input
              className="build-release__input"
              onChange={(event) =>
                update({
                  appIdentifiers: {
                    ...draft.appIdentifiers,
                    iosBundleIdentifier: event.target.value || undefined,
                  },
                })
              }
              value={draft.appIdentifiers.iosBundleIdentifier ?? ""}
            />
          </label>
        </div>
      </fieldset>

      <fieldset className="build-release__fieldset">
        <legend>Build profiles</legend>
        {draft.buildProfiles.map((build, index) => (
          <div
            className="build-release__editor-row"
            key={`${build.id}-${index}`}
          >
            <div className="build-release__grid">
              <label className="build-release__label">
                Label
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateBuild(index, { label: event.target.value })
                  }
                  value={build.label}
                />
              </label>
              <label className="build-release__label">
                Profile id
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateBuild(index, { id: event.target.value })
                  }
                  value={build.id}
                />
              </label>
              <label className="build-release__label">
                Platform
                <select
                  className="build-release__input"
                  onChange={(event) =>
                    updateBuild(index, {
                      platform: event.target.value as BuildPlatformView,
                    })
                  }
                  value={build.platform}
                >
                  {PLATFORMS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="build-release__label">
                Build type
                <select
                  className="build-release__input"
                  onChange={(event) =>
                    updateBuild(index, {
                      kind: event.target.value as BuildKindView,
                    })
                  }
                  value={build.kind}
                >
                  {KINDS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="build-release__label">
                Environment
                <select
                  className="build-release__input"
                  onChange={(event) =>
                    updateBuild(index, {
                      environment: event.target
                        .value as (typeof ENVIRONMENTS)[number],
                    })
                  }
                  value={build.environment}
                >
                  {ENVIRONMENTS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="build-release__label">
                Timeout (minutes)
                <input
                  className="build-release__input"
                  min={1}
                  onChange={(event) =>
                    updateBuild(index, {
                      timeoutMs: Math.max(
                        10_000,
                        Math.min(
                          4 * 60 * 60_000,
                          Number(event.target.value) * 60_000,
                        ),
                      ),
                    })
                  }
                  type="number"
                  value={Math.round(build.timeoutMs / 60_000)}
                />
              </label>
              <label className="build-release__label">
                Estimated cost (USD)
                <input
                  className="build-release__input"
                  min={0}
                  onChange={(event) =>
                    updateBuild(index, {
                      estimatedCostUsdCents: Math.max(
                        0,
                        Math.round(Number(event.target.value) * 100),
                      ),
                    })
                  }
                  step={0.01}
                  type="number"
                  value={build.estimatedCostUsdCents / 100}
                />
              </label>
            </div>
            <label className="build-release__label">
              Build steps (one command per line)
              <textarea
                className="build-release__input build-release__textarea"
                onChange={(event) =>
                  updateBuild(index, {
                    steps: splitLines(event.target.value),
                  })
                }
                rows={3}
                value={build.steps.join("\n")}
              />
            </label>
            <label className="build-release__label">
              Artifact locations (one glob per line)
              <textarea
                className="build-release__input build-release__textarea"
                onChange={(event) =>
                  updateBuild(index, {
                    artifactPatterns: splitLines(event.target.value),
                  })
                }
                rows={2}
                value={build.artifactPatterns.join("\n")}
              />
            </label>
            <button
              className="secondary-button"
              disabled={busy || draft.buildProfiles.length <= 1}
              onClick={() =>
                update({
                  buildProfiles: draft.buildProfiles.filter(
                    (_, position) => position !== index,
                  ),
                })
              }
            >
              Remove build profile
            </button>
          </div>
        ))}
        <button
          className="secondary-button"
          disabled={busy}
          onClick={() =>
            update({
              buildProfiles: [
                ...draft.buildProfiles,
                {
                  artifactPatterns: ["dist/**/*"],
                  environment: "local",
                  estimatedCostUsdCents: 0,
                  id: `build-${draft.buildProfiles.length + 1}`,
                  kind: "preview",
                  label: "New build profile",
                  platform: draft.platforms[0] ?? "macos",
                  steps: [],
                  timeoutMs: 20 * 60_000,
                },
              ],
            })
          }
        >
          Add build profile
        </button>
      </fieldset>

      <fieldset className="build-release__fieldset">
        <legend>Release destinations</legend>
        {draft.destinations.map((destination, index) => (
          <div
            className="build-release__editor-row"
            key={`${destination.id}-${index}`}
          >
            <div className="build-release__grid">
              <label className="build-release__label">
                Destination id
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, { id: event.target.value })
                  }
                  value={destination.id}
                />
              </label>
              <label className="build-release__label">
                Display name
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, {
                      displayName: event.target.value,
                    })
                  }
                  value={destination.displayName}
                />
              </label>
              <label className="build-release__label">
                Kind
                <select
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, { kind: event.target.value })
                  }
                  value={destination.kind}
                >
                  {DESTINATION_KINDS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="build-release__label">
                Platform
                <select
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, {
                      platform: event.target.value as BuildPlatformView,
                    })
                  }
                  value={destination.platform}
                >
                  {PLATFORMS.map((item) => (
                    <option key={item} value={item}>
                      {item}
                    </option>
                  ))}
                </select>
              </label>
              <label className="build-release__label">
                Store app id / identifier
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, {
                      identifier: event.target.value || undefined,
                    })
                  }
                  placeholder="Google package name or numeric Apple app id"
                  value={destination.identifier ?? ""}
                />
              </label>
              <label className="build-release__label">
                Default track
                <input
                  className="build-release__input"
                  onChange={(event) =>
                    updateDestination(index, {
                      defaultTrack: event.target.value || undefined,
                    })
                  }
                  value={destination.defaultTrack ?? ""}
                />
              </label>
            </div>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() =>
                update({
                  destinations: draft.destinations.filter(
                    (_, position) => position !== index,
                  ),
                })
              }
            >
              Remove destination
            </button>
          </div>
        ))}
        <button
          className="secondary-button"
          disabled={busy}
          onClick={() =>
            update({
              destinations: [
                ...draft.destinations,
                {
                  displayName: "New destination",
                  id: `destination-${draft.destinations.length + 1}`,
                  kind: "custom",
                  platform: draft.platforms[0] ?? "macos",
                },
              ],
            })
          }
        >
          Add destination
        </button>
      </fieldset>

      <fieldset className="build-release__fieldset">
        <legend>Tests and versioning</legend>
        <label className="build-release__label">
          Test commands (one per line)
          <textarea
            className="build-release__input build-release__textarea"
            onChange={(event) =>
              update({ testCommands: splitLines(event.target.value) })
            }
            rows={2}
            value={draft.testCommands.join("\n")}
          />
        </label>
        <div className="build-release__grid">
          <label className="build-release__label">
            Version source
            <select
              className="build-release__input"
              onChange={(event) =>
                update({
                  versioningRules: {
                    ...draft.versioningRules,
                    versionSource: event.target
                      .value as ReleaseProfileView["versioningRules"]["versionSource"],
                  },
                })
              }
              value={draft.versioningRules.versionSource}
            >
              {[
                "app_config",
                "git_tag",
                "gradle",
                "manual",
                "package_json",
              ].map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label className="build-release__label">
            Build number source
            <select
              className="build-release__input"
              onChange={(event) =>
                update({
                  versioningRules: {
                    ...draft.versioningRules,
                    buildNumberSource: event.target
                      .value as ReleaseProfileView["versioningRules"]["buildNumberSource"],
                  },
                })
              }
              value={draft.versioningRules.buildNumberSource}
            >
              {["git_count", "manual", "store"].map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <label className="build-release__label">
            <input
              checked={draft.versioningRules.allowAutoIncrement}
              onChange={(event) =>
                update({
                  versioningRules: {
                    ...draft.versioningRules,
                    allowAutoIncrement: event.target.checked,
                  },
                })
              }
              type="checkbox"
            />
            Allow automatic build-number increment
          </label>
        </div>
      </fieldset>

      <fieldset className="build-release__fieldset">
        <legend>Expenditure limits</legend>
        <div className="build-release__grid">
          {(
            [
              ["perBuildUsdCents", "Per build (USD)"],
              ["perReleaseUsdCents", "Per release (USD)"],
              ["monthlyUsdCents", "Monthly (USD)"],
            ] as const
          ).map(([key, label]) => (
            <label className="build-release__label" key={key}>
              {label}
              <input
                className="build-release__input"
                min={0}
                onChange={(event) =>
                  update({
                    expenditureLimits: {
                      ...draft.expenditureLimits,
                      [key]: Math.max(
                        0,
                        Math.round(Number(event.target.value) * 100),
                      ),
                    },
                  })
                }
                step={0.01}
                type="number"
                value={draft.expenditureLimits[key] / 100}
              />
            </label>
          ))}
        </div>
      </fieldset>

      {(draft.signingReferences.length > 0 ||
        draft.credentialReferences.length > 0) && (
        <fieldset className="build-release__fieldset">
          <legend>Secure references (preserved)</legend>
          <p className="build-release__hint">
            These reference keys in Teyrin's encrypted credential store. Key
            material is never stored in a release profile; manage it in Settings
            or below.
          </p>
          <ul>
            {[...draft.signingReferences, ...draft.credentialReferences].map(
              (reference) => (
                <li
                  key={`${reference.kind}:${reference.provider}:${reference.reference}`}
                >
                  {reference.kind} · {reference.provider} ·{" "}
                  {reference.reference}
                </li>
              ),
            )}
          </ul>
        </fieldset>
      )}

      <div className="build-release__row">
        <button
          className="primary-button"
          disabled={busy}
          onClick={() =>
            onSave({
              ...draft,
              revision: profile.revision + 1,
              updatedAt: new Date().toISOString(),
            })
          }
        >
          Save profile
        </button>
        <button className="secondary-button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function splitLines(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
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
