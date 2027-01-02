import type { DeveloperWorkspaceViewV1 } from "@teyrin/contracts";

declare global {
  /** Settings → Computer control. */
  /** A detail saved for forms: its name and a hint, never the value. */
  interface PrivateDetailView {
    readonly hint: string;
    readonly label: string;
  }

  interface ComputerControlSettingsView {
    readonly enabled: boolean;
    readonly autoApproveRoutine: boolean;
  }
  type ComputerPermissionStateView =
    "granted" | "denied" | "not_determined" | "unknown" | "not_applicable";
  interface ComputerPermissionsView {
    readonly accessibility: ComputerPermissionStateView;
    readonly screenRecording: ComputerPermissionStateView;
  }
  type AutonomyPresetIdView =
    "all_builder" | "app_deploy" | "code_build" | "git_github";

  type DeployTargetProviderView = "netlify" | "vercel";

  interface DeployTargetStatusView {
    readonly netlify: { readonly configured: boolean };
    readonly vercel: {
      readonly configured: boolean;
      readonly teamId?: string;
    };
  }

  type BuildPlatformView =
    "android" | "ios" | "linux" | "macos" | "web" | "windows";
  type BuildKindView = "debug" | "preview" | "production" | "release" | "test";

  interface BuildArtifactView {
    readonly artifactId: string;
    readonly buildId: string;
    readonly buildKind: BuildKindView;
    readonly buildNumber: string;
    readonly commitSha: string;
    readonly environment: string;
    readonly fileName: string;
    readonly mediaType: string;
    readonly metadata?: {
      readonly applicationId?: string;
      readonly architecture?: string;
      readonly signingCertificateSha256?: string;
      readonly versionCode?: string;
      readonly versionName?: string;
    };
    readonly platform: BuildPlatformView;
    readonly profileId?: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly sha256: string;
    readonly signingStatus: string;
    readonly sizeBytes: number;
    readonly status: string;
    readonly verification: {
      readonly stages?: {
        readonly artifactCollected: boolean;
        readonly buildCompleted: boolean;
        readonly integrityVerified: boolean;
        readonly metadataVerified: boolean;
        readonly releaseEligible: boolean;
        readonly signingVerified: boolean;
      };
      readonly status: string;
    };
    readonly version: string;
  }

  interface StoredBuildArtifactView {
    readonly artifact: BuildArtifactView;
    readonly downloadName: string;
    readonly storedAt: string;
  }

  interface ReleaseRunView {
    readonly attempt: number;
    readonly buildId?: string;
    readonly buildNumber: string;
    readonly commitSha: string;
    readonly destinationId: string;
    readonly history: readonly {
      readonly at: string;
      readonly evidence: { readonly detail: string; readonly source: string };
      readonly stage: string;
    }[];
    readonly platform: BuildPlatformView;
    readonly profileId: string;
    readonly projectId: string;
    readonly runId: string;
    readonly stage: string;
    readonly track?: string;
    readonly updatedAt: string;
    readonly version: string;
  }

  interface ReleaseCredentialReferenceView {
    readonly description: string;
    readonly kind: string;
    readonly provider: string;
    readonly reference: string;
  }

  interface ReleaseProfileView {
    readonly appIdentifiers: {
      readonly androidApplicationId?: string;
      readonly expoSlug?: string;
      readonly iosBundleIdentifier?: string;
      readonly macosBundleIdentifier?: string;
      readonly windowsAppId?: string;
    };
    readonly approvalRequirements: {
      readonly production: true;
      readonly submit: true;
      readonly upload: true;
    };
    readonly contractVersion: string;
    readonly createdAt: string;
    readonly credentialReferences: readonly ReleaseCredentialReferenceView[];
    readonly framework?: string;
    readonly signingReferences: readonly ReleaseCredentialReferenceView[];
    readonly testCommands: readonly string[];
    readonly updatedAt: string;
    readonly versioningRules: {
      readonly allowAutoIncrement: boolean;
      readonly buildNumberSource: "git_count" | "manual" | "store";
      readonly strategy:
        | "expo-app-config"
        | "gradle"
        | "semver-npm"
        | "xcode-project"
        | "unknown";
      readonly versionSource:
        "app_config" | "git_tag" | "gradle" | "manual" | "package_json";
    };
    readonly preferredTracks: Readonly<Record<string, string>>;
    readonly buildProfiles: readonly {
      readonly artifactPatterns: readonly string[];
      readonly environment: string;
      readonly estimatedCostUsdCents: number;
      readonly id: string;
      readonly kind: BuildKindView;
      readonly label: string;
      readonly platform: BuildPlatformView;
      readonly steps: readonly string[];
      readonly timeoutMs: number;
    }[];
    readonly destinations: readonly {
      readonly defaultTrack?: string;
      readonly displayName: string;
      readonly id: string;
      readonly identifier?: string;
      readonly kind: string;
      readonly platform: BuildPlatformView;
    }[];
    readonly expenditureLimits: {
      readonly monthlyUsdCents: number;
      readonly perBuildUsdCents: number;
      readonly perReleaseUsdCents: number;
    };
    readonly platforms: readonly BuildPlatformView[];
    readonly profileId: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly revision: number;
  }

  interface ReleaseCredentialStatusView {
    readonly appStoreConnect: {
      readonly configured: boolean;
      readonly issuerId?: string;
      readonly keyId?: string;
    };
    readonly googlePlay: {
      readonly clientEmail?: string;
      readonly configured: boolean;
    };
  }

  type BuildProgressEventView =
    | {
        readonly buildId: string;
        readonly kind: BuildKindView;
        readonly planId: string;
        readonly platform: BuildPlatformView;
        readonly steps: readonly string[];
        readonly type: "build.started";
      }
    | {
        readonly buildId: string;
        readonly command: string;
        readonly index: number;
        readonly label: string;
        readonly status:
          "cancelled" | "failed" | "passed" | "running" | "timed_out";
        readonly type: "build.step";
      }
    | {
        readonly artifactId: string;
        readonly buildId: string;
        readonly fileName: string;
        readonly sha256?: string;
        readonly sizeBytes: number;
        readonly type: "build.artifact";
      }
    | {
        readonly buildId: string;
        readonly detail: string;
        readonly status: "cancelled" | "failed" | "succeeded";
        readonly type: "build.finished";
      };

  interface BuildOperationView {
    readonly actualCostUsdCents?: number;
    readonly artifactIds: readonly string[];
    readonly authorisedCostUsdCents: number;
    readonly buildId?: string;
    readonly buildNumber: string;
    readonly commitSha: string;
    readonly detail: string;
    readonly environment: string;
    readonly error?: string;
    readonly estimatedCostUsdCents: number;
    readonly finishedAt?: string;
    readonly kind: BuildKindView;
    readonly operationId: string;
    readonly platform: BuildPlatformView;
    readonly profileId: string;
    readonly projectId: string;
    readonly remoteBuildId?: string;
    readonly stage: string;
    readonly status: string;
    readonly stepCount: number;
    readonly stepIndex: number;
    readonly stepLabel: string;
    readonly updatedAt: string;
    readonly version: string;
  }

  interface RegulatoryAnswersView {
    readonly advertisingConfirmed: boolean;
    readonly ageRating?: string;
    readonly confirmedAt?: string;
    readonly contentRightsConfirmed: boolean;
    readonly dataSafetyConfirmed: boolean;
    readonly encryptionDeclaration?:
      "exempt" | "not_encrypted" | "uses_encryption";
    readonly exportComplianceConfirmed: boolean;
    readonly privacyPolicyUrl?: string;
    readonly projectId: string;
  }

  interface ReleaseReadinessView {
    readonly checks: readonly {
      readonly code: string;
      readonly detail: string;
      readonly status: "failed" | "passed" | "warning";
    }[];
    readonly missingRegulatory: readonly string[];
    readonly ready: boolean;
  }

  interface BuildReleaseSnapshotView {
    readonly activeBuildIds: readonly string[];
    readonly builds: readonly StoredBuildArtifactView[];
    readonly operations?: readonly BuildOperationView[];
    readonly credentials: ReleaseCredentialStatusView;
    readonly profiles: readonly ReleaseProfileView[];
    readonly runs: readonly ReleaseRunView[];
    readonly workspaces: readonly {
      readonly hostCapable: boolean;
      readonly id: string;
      readonly name: string;
      readonly projectId?: string;
    }[];
  }

  interface ReleaseApprovalView {
    readonly approvalDigest: string;
    readonly artifact: BuildArtifactView;
    readonly fields: readonly {
      readonly label: string;
      readonly value: string;
    }[];
    readonly run: ReleaseRunView;
  }

  /** The token itself is typed in Teyrin's secure key window. */
  type DeployTargetSaveInputView =
    | {
        readonly provider: "netlify";
      }
    | {
        readonly provider: "vercel";
        readonly teamId?: string;
      };

  interface ChatLimitsInput {
    readonly maxEstimatedCostUsdCents: number;
    readonly maxModelRounds?: number;
    readonly maxToolCalls: number;
    readonly maxToolCallsPerRound: number;
  }

  interface ChatLimitsView extends ChatLimitsInput {
    readonly ceilings: {
      readonly maxEstimatedCostUsdCents: number;
      readonly maxModelRounds?: number;
      readonly maxToolCalls: number;
      readonly maxToolCallsPerRound: number;
    };
  }

  interface MicrosoftConnectionView {
    readonly capabilities: readonly string[];
    readonly displayName: string;
    readonly health: {
      readonly errorCode?: string;
      readonly status: string;
    };
    readonly id: string;
    readonly status: string;
    readonly userPrincipalName: string;
  }

  interface MemoryItemView {
    readonly category: string;
    readonly classification: string;
    readonly confidence: number;
    readonly createdAt: string;
    readonly expiresAt?: string;
    readonly history: readonly {
      readonly occurredAt: string;
      readonly reason: string;
      readonly type: string;
    }[];
    readonly id: string;
    readonly localOnly?: boolean;
    readonly pinned: boolean;
    readonly projectId?: string;
    readonly provenance: readonly string[];
    readonly scope: "user_private" | "workspace_private";
    readonly source: string;
    readonly status: string;
    readonly text: string;
    readonly updatedAt: string;
    readonly validFrom?: string;
    readonly validTo?: string;
    readonly why: string;
  }

  interface MemoryConflictGroupView {
    readonly key: string;
    readonly records: readonly MemoryItemView[];
  }

  interface MemorySemanticIndexView {
    readonly backend: "local-semantic" | "ollama";
    readonly conversationVectors: number;
    readonly memoryVectors: number;
    readonly modelId: string;
  }

  interface MemorySavedTelemetryView {
    readonly action: "added" | "removed" | "superseded" | "updated";
    readonly messageHash?: string;
    readonly recordId: string;
    readonly scope: "user_private" | "workspace_private";
    readonly supersededIds?: readonly string[];
    readonly text: string;
  }

  interface MemoryUsedTelemetryView {
    readonly pinned?: boolean;
    readonly projectName?: string;
    readonly recordId: string;
    readonly scope: "user_private" | "workspace_private";
    readonly score?: number;
    readonly shortLabel?: string;
    readonly sourceConversationId?: string;
    readonly sourceConversationTitle?: string;
    readonly sourceDate?: string;
    readonly text: string;
  }

  interface PendingSensitiveMemoryViewV1 {
    readonly category: string;
    readonly conversationId?: string;
    readonly createdAt: string;
    readonly messageHash: string;
    readonly pendingId: string;
    readonly reason: string;
    readonly scope: "user_private" | "workspace_private";
    readonly sourceConversationTitle?: string;
    readonly text: string;
  }

  interface MemoryNoticeEventView {
    readonly action?: "added" | "removed" | "updated";
    readonly conversationId?: string;
    readonly kind: "ask_sensitive" | "saved";
    readonly messageHash?: string;
    readonly pendingId?: string;
    readonly reason?: string;
    readonly recordId?: string;
    readonly supersededIds?: readonly string[];
    readonly text: string;
  }

  interface MemoryUndoResultView {
    readonly deletedId: string;
    readonly memoryState: FounderMemoryStateView;
    readonly restoredIds: readonly string[];
  }

  interface MemoryRespondPendingResultView {
    readonly memoryState: FounderMemoryStateView;
    readonly recordId?: string;
  }

  interface FounderMemoryStateView {
    readonly automaticMemoryPreference: "off" | "on";
    readonly averageConfidence: number;
    readonly candidates: number;
    readonly conflicts: readonly MemoryConflictGroupView[];
    readonly crossProjectRecall: boolean;
    readonly crossProjectRecallPromptPending?: boolean;
    readonly eventChainValid: boolean;
    readonly items: readonly MemoryItemView[];
    readonly ownerProfileSummary?: string;
    readonly semanticIndex: MemorySemanticIndexView;
  }

  interface FounderActionView {
    readonly actionId: string;
    readonly destinationLabel: string;
    readonly expiresAt: string;
    readonly kind: string;
    readonly payloadHash: string;
    readonly preview: string;
    readonly previewHash: string;
    readonly revision: number;
    readonly requiresApproval: boolean;
    readonly riskTier: number;
    readonly status: string;
    readonly taskId: string;
    readonly updatedAt: string;
  }

  interface MicrosoftDesktopState {
    readonly authorisationPending: boolean;
    readonly configured: boolean;
    readonly connections: readonly MicrosoftConnectionView[];
  }

  interface MicrosoftOAuthConfigStatusView {
    readonly clientIdHint?: string;
    readonly configured: boolean;
    readonly source: "builtin" | "custom" | "env" | "none";
    readonly tenantId?: string;
  }

  interface MicrosoftEvidenceRootView {
    readonly connectionId: string;
    readonly kind:
      "microsoft_onedrive" | "microsoft_outlook" | "microsoft_sharepoint";
    readonly lastSyncedAt?: string;
    readonly name: string;
    readonly providerObjectId: string;
    readonly rootId: string;
    readonly providerParentObjectId?: string;
    readonly selected: boolean;
  }

  interface MicrosoftSharePointSiteView {
    readonly deepLink?: string;
    readonly name: string;
    readonly providerObjectId: string;
  }

  interface MicrosoftEvidenceView {
    readonly roots: readonly MicrosoftEvidenceRootView[];
  }

  interface MicrosoftEvidenceResultView {
    readonly classification:
      "confidential" | "internal" | "public" | "restricted";
    readonly citation: {
      readonly classification:
        "confidential" | "internal" | "public" | "restricted";
      readonly checksum: string;
      readonly deepLink?: string;
      readonly locator: string;
      readonly permissionCapturedAt?: string;
      readonly permissionLineage?: readonly string[];
      readonly permissionStatus: "active" | "revoked";
      readonly sourceId: string;
      readonly title: string;
      readonly versionId: string;
    };
    readonly snippet: string;
    readonly sourceType: "attachment" | "email" | "file";
    readonly title: string;
  }

  interface MicrosoftSyncSummaryView {
    readonly changed: number;
    readonly deleted: number;
    readonly hasMore: boolean;
    readonly rootsProcessed: number;
  }

  interface WorkspaceCatalogueView {
    readonly activeWorkspaceId: string;
    readonly revision: number;
    readonly workspaceEpoch: number;
    readonly workspaces: readonly {
      readonly id: string;
      readonly name: string;
      readonly revision: number;
      readonly selected: boolean;
      readonly status: "active" | "archived";
      readonly updatedAt: string;
    }[];
  }

  interface ProjectCatalogueView {
    readonly projects: readonly {
      readonly id: string;
      readonly name: string;
      readonly parentProjectId?: string;
      readonly revision: number;
      readonly selected: boolean;
      readonly status: "active" | "archived";
      readonly updatedAt: string;
    }[];
    readonly revision: number;
    readonly selectedProjectId?: string;
  }

  interface DesktopArtifactView {
    readonly artifactId: string;
    readonly createdAt: string;
    readonly format:
      | "csv"
      | "docx"
      | "html"
      | "json"
      | "jsonl"
      | "md"
      | "mmd"
      | "pdf"
      | "png"
      | "pptx"
      | "svg"
      | "toml"
      | "tsv"
      | "txt"
      | "xer"
      | "xlsx"
      | "xml"
      | "xsd"
      | "yaml";
    readonly previewDataUrl?: string;
    readonly sizeBytes: number;
    readonly status: "ready";
    readonly title: string;
    readonly verification: "passed";
    readonly versionId: string;
  }

  /** Mirrors `WorkbookViewV1` in @teyrin/office-writer. */
  interface WorkbookPreviewView {
    readonly contractVersion: 1;
    readonly sheets: readonly {
      readonly charts: readonly {
        readonly background?: string;
        readonly column: number;
        readonly height: number;
        readonly row: number;
        readonly svg: string;
        readonly title: string;
        readonly width: number;
      }[];
      readonly columns: readonly number[];
      readonly frozenColumns: number;
      readonly frozenRows: number;
      readonly gridLines: boolean;
      readonly moreColumns: number;
      readonly moreRows: number;
      readonly name: string;
      readonly rows: readonly {
        readonly cells: readonly {
          readonly color?: string;
          readonly column: number;
          readonly columnSpan?: number;
          readonly formula?: string;
          readonly kind: "number" | "other" | "text";
          readonly rowSpan?: number;
          readonly style: number;
          readonly text: string;
          readonly value?: number;
        }[];
        readonly height: number;
        readonly row: number;
      }[];
      readonly styles: readonly {
        readonly align?: "center" | "left" | "right";
        readonly bold?: true;
        readonly borderBottom?: string;
        readonly borderLeft?: string;
        readonly borderRight?: string;
        readonly borderTop?: string;
        readonly color?: string;
        readonly fill?: string;
        readonly font?: string;
        readonly indent?: number;
        readonly italic?: true;
        readonly size?: number;
        readonly strike?: true;
        readonly underline?: true;
        readonly valign?: "bottom" | "middle" | "top";
        readonly wrap?: true;
      }[];
    }[];
  }

  interface ArtifactPreviewPageView {
    readonly dataUrl: string;
    readonly page: number;
  }

  type TitleBarThemeInputView =
    | "dark"
    | "light"
    | "system"
    | {
        readonly color?: string;
        readonly height?: number;
        readonly isDark?: boolean;
        readonly preference?: "dark" | "light" | "system";
        readonly symbolColor?: string;
        readonly theme?: "dark" | "light" | "system";
      };

  interface TitleBarThemeResultView {
    readonly applied: boolean;
    readonly color: string;
    readonly height: number;
    readonly symbolColor: string;
    readonly theme: "dark" | "light";
  }

  interface ScheduledTaskView {
    readonly budget: {
      readonly maxCostUsdCentsPerRun: number;
      readonly maxDurationMs: number;
      readonly maxRunsPerDay: number;
    };
    readonly cadence:
      | { readonly kind: "one_off"; readonly runAt: string }
      | { readonly kind: "daily"; readonly localTime: string }
      | {
          readonly everyHours: number;
          readonly kind: "hourly";
          readonly minute: number;
        }
      | {
          readonly daysOfWeek: readonly number[];
          readonly kind: "weekly";
          readonly localTime: string;
        };
    readonly history: readonly {
      readonly completedAt?: string;
      readonly costUsdCents: number;
      readonly errorCode?: string;
      readonly occurrenceAt: string;
      readonly runId: string;
      readonly startedAt: string;
      readonly status:
        "cancelled" | "completed" | "failed" | "running" | "skipped";
    }[];
    readonly name: string;
    readonly nextRunAt?: string;
    readonly prompt: string;
    readonly revision: number;
    readonly scheduleId: string;
    readonly status: "active" | "paused";
    readonly taskCapability: "analyse" | "create_artifact" | "read" | "search";
    readonly timeZone: string;
    readonly missedRunPolicy?: "coalesce" | "run_on_resume" | "skip";
    readonly modelRouteId?: string;
    readonly privacyCeiling?: "confidential" | "internal" | "public";
    readonly skillRef?: {
      readonly skillId: string;
      readonly skillVersion: number;
    };
    readonly sourceIds?: readonly string[];
  }

  interface ScheduledTaskInputView {
    readonly budget: {
      readonly maxCostUsdCentsPerRun: number;
      readonly maxDurationMs: number;
      readonly maxRunsPerDay: number;
    };
    readonly cadence:
      | { readonly kind: "one_off"; readonly runAt: string }
      | { readonly kind: "daily"; readonly localTime: string }
      | {
          readonly everyHours: number;
          readonly kind: "hourly";
          readonly minute: number;
        }
      | {
          readonly daysOfWeek: readonly number[];
          readonly kind: "weekly";
          readonly localTime: string;
        };
    readonly idempotencyKey: string;
    readonly missedRunPolicy: "coalesce" | "run_on_resume" | "skip";
    readonly modelId?: string;
    readonly modelRouteId: string;
    readonly name: string;
    readonly privacyCeiling: "confidential" | "internal" | "public";
    readonly prompt: string;
    readonly requiresLocalDevice: boolean;
    readonly skillRef?: {
      readonly skillId: string;
      readonly skillVersion: number;
    };
    readonly sourceIds: readonly string[];
    readonly taskCapability: "analyse" | "create_artifact" | "read" | "search";
    readonly timeZone: string;
  }

  type AutoRoutingModeView = "balanced" | "best_quality" | "lowest_cost";

  type RoutingPresetView =
    | "autonomous_value"
    | "local_only"
    | "cheapest_verified"
    | "balanced"
    | "maximum_quality"
    | "subscription_first"
    | "speed"
    | "custom";

  type ModelQualityTierView = "fast" | "flagship" | "strong";

  interface LocalCliModelView {
    readonly contextTokens?: number;
    readonly id: string;
    readonly isDefault?: boolean;
    readonly label: string;
    readonly tier: ModelQualityTierView;
  }

  interface RouteTableStateView {
    readonly autoRoutingMode?: AutoRoutingModeView;
    readonly routingPreset?: RoutingPresetView;
    readonly cooldowns?: readonly {
      readonly key: string;
      readonly remainingMs: number;
    }[];
    readonly kinds: readonly {
      readonly kind: string;
      readonly label: string;
    }[];
    readonly models: readonly {
      readonly label?: string;
      readonly model: string;
      readonly providerId: string;
      readonly tier?: ModelQualityTierView;
    }[];
    readonly table: Readonly<
      Record<
        string,
        {
          readonly locked?: boolean;
          readonly model: string;
          readonly providerId: string;
        }
      >
    >;
  }

  interface DayUsageView {
    readonly apiRequests?: number;
    readonly costUsd: number;
    readonly estimatedCostUsd?: number;
    readonly executionRounds?: number;
    readonly failedAttemptCostUsd?: number;
    readonly knownCostUsd?: number;
    readonly localRounds?: number;
    readonly requests: number;
    readonly retryCostUsd?: number;
    readonly subscriptionRounds?: number;
    readonly successfulTasks?: number;
    readonly unpricedRequests: number;
    readonly unpricedRounds?: number;
    readonly userTasks?: number;
  }

  interface CodeCheckpointActorView {
    readonly id?: string;
    readonly kind: "agent" | "collaborator" | "owner";
    readonly label?: string;
  }

  interface CodeWorkspaceView {
    readonly allowedBranches?: readonly string[];
    readonly baseBranch?: string;
    readonly baseCommit: string;
    readonly checkpoints: readonly {
      readonly actor?: CodeCheckpointActorView;
      readonly at: string;
      readonly commit: string;
      readonly headBranch?: string;
      readonly headCommit?: string;
      readonly label: string;
    }[];
    readonly createdAt: string;
    readonly id: string;
    /** The folder is not where it was: moved, deleted or on an absent drive. */
    readonly missing?: true;
    readonly mode?: "direct" | "sandbox" | "worktree";
    /** "host" when the owner lets this folder's commands run on this computer. */
    readonly execution?: "sandbox" | "host";
    readonly name: string;
    readonly nestedGitRepos?: readonly string[];
    readonly projectId?: string;
    readonly source:
      | { readonly kind: "clone"; readonly url: string }
      | {
          readonly hostPath?: string;
          readonly kind: "folder";
          readonly label: string;
        }
      | {
          readonly branch: string;
          readonly hostRepoPath: string;
          readonly kind: "worktree";
          readonly label: string;
          readonly worktreePath: string;
        };
  }

  interface CodeStateView {
    readonly activeWorkspaceId?: string;
    readonly workspaces: readonly CodeWorkspaceView[];
  }

  interface ParsedDiffLineView {
    readonly newLine?: number;
    readonly oldLine?: number;
    readonly raw: string;
    readonly text: string;
    readonly type: "add" | "context" | "del" | "meta";
  }

  interface ParsedDiffHunkView {
    readonly header: string;
    readonly id: string;
    readonly index: number;
    readonly lines: readonly ParsedDiffLineView[];
    readonly newLines: number;
    readonly newStart: number;
    readonly oldLines: number;
    readonly oldStart: number;
    readonly rawPatch: string;
  }

  interface ParsedDiffFileView {
    readonly additions: number;
    readonly deletions: number;
    readonly displayPath: string;
    readonly headers: readonly string[];
    readonly hunks: readonly ParsedDiffHunkView[];
    readonly id: string;
    readonly newPath: string;
    readonly oldPath: string;
    readonly status: "added" | "binary" | "deleted" | "modified" | "renamed";
  }

  interface CodeExportPreviewView {
    readonly cleanApply: boolean;
    readonly files: readonly {
      readonly path: string;
      readonly status: string;
    }[];
    readonly patch: string;
    readonly summary: string;
    readonly targetPath: string;
  }

  interface CodeExportResultView {
    readonly appliedFiles: number;
    readonly summary: string;
    readonly targetPath: string;
  }

  interface CodeBranchesView {
    readonly current: string;
    readonly local: readonly string[];
    readonly remote: readonly string[];
  }

  interface CodeRemoteStatusView {
    readonly status:
      | "up_to_date"
      | "behind"
      | "ahead"
      | "diverged"
      | "local_only"
      | "no_remote"
      | "auth_required"
      | "unreachable";
    readonly currentBranch: string;
    readonly defaultBranch?: string;
    readonly remoteUrl?: string;
    readonly behindCount?: number;
    readonly aheadCount?: number;
    readonly defaultBehindCount?: number;
    readonly checkedAt: string;
    readonly summary: string;
  }

  interface CodeCommitLogEntryView {
    readonly author: string;
    readonly date: string;
    readonly hash: string;
    readonly subject: string;
  }

  interface CodeGitAuthorView {
    readonly email: string;
    readonly name: string;
    readonly source: "host" | "saved" | "unset";
  }

  interface CodeToolchainEntryView {
    readonly available: boolean;
    readonly id: string;
    readonly name: string;
    readonly path?: string;
    readonly version?: string;
  }

  interface CodeDevcontainerSummaryView {
    readonly build?: {
      readonly context?: string;
      readonly dockerfile?: string;
    };
    readonly forwardPorts?: readonly (number | string)[];
    readonly image?: string;
    readonly name?: string;
    readonly path: string;
    readonly postCreateCommand?: string | readonly string[];
  }

  interface CodeToolchainReportView {
    readonly checkedAt: string;
    readonly devcontainer?: CodeDevcontainerSummaryView;
    readonly missingRecommended: readonly string[];
    readonly tools: readonly CodeToolchainEntryView[];
  }

  interface CodeToolchainProvisionResultView {
    readonly installed: readonly string[];
    readonly ok: boolean;
    readonly output: string;
    readonly report: CodeToolchainReportView;
    readonly warnings: readonly string[];
  }

  interface CodeDiagnosticItemView {
    readonly code?: string;
    readonly column?: number;
    readonly file: string;
    readonly line?: number;
    readonly message: string;
    readonly severity: "error" | "warning";
    readonly source: "eslint" | "pyright" | "python" | "tsc";
  }

  interface CodeDiagnosticsResultView {
    readonly durationMs: number;
    readonly errors: readonly CodeDiagnosticItemView[];
    readonly runnersUsed: readonly string[];
    readonly summary: string;
    readonly timedOut: boolean;
    readonly warnings: readonly CodeDiagnosticItemView[];
  }

  interface CodeProgressEventView {
    readonly bytesCopied?: number;
    readonly detail?: string;
    readonly operation?: "clone" | "open_folder" | "open_worktree";
    readonly phase: string;
  }

  interface CodeTerminalEventView {
    readonly at: string;
    readonly chunk: string;
    readonly event?: string;
    readonly exitCode?: number;
    readonly exited?: boolean;
    readonly kind?: string;
    readonly label?: string;
    readonly processId?: string;
    readonly running?: boolean;
    readonly source: "command" | "process" | "shell" | "status";
    readonly status?: "exited" | "running" | "stopped";
    readonly stream: "stderr" | "stdout";
    readonly workspaceId: string;
  }

  interface CodeBackgroundProcessView {
    readonly command: string;
    readonly endedAt?: string;
    readonly exitCode?: number;
    readonly id: string;
    readonly label: string;
    readonly network: boolean;
    readonly startedAt: string;
    readonly status: "exited" | "running" | "stopped";
    readonly workspaceId: string;
  }

  interface UsageSummaryView {
    readonly month?: DayUsageView;
    readonly thirtyDays?: readonly (DayUsageView & { readonly day: string })[];
    readonly today: DayUsageView;
    readonly week: readonly (DayUsageView & { readonly day: string })[];
  }

  interface MonthlySpendAlertView {
    readonly thresholdUsdCents: number | null;
  }

  interface RollingSpendCapsView {
    readonly dailyUsdCents: number | null;
    readonly weeklyUsdCents: number | null;
    readonly monthlyUsdCents: number | null;
    readonly inFlightReservedUsd?: number;
  }

  interface PersistedToolStepV1 {
    readonly argsPreview?: string;
    readonly durationMs?: number;
    readonly id: string;
    readonly label: string;
    readonly name: string;
    readonly outputPreview?: string;
    readonly phase: "completed" | "proposed" | "running";
    readonly round: number;
    readonly status: "completed" | "denied" | "failed" | "running";
  }

  interface PersistedRunRouteV1 {
    readonly displayName: string;
    readonly model: string;
    readonly providerId: string;
    readonly reason: string;
  }

  type PersistedRunAuthorV1 = "collaborator" | "owner";

  type ApprovalDecisionKindView =
    | "allow_once"
    | "allow_pattern"
    | "allow_session"
    | "always_allow"
    | "deny"
    | "deny_session";

  type ApprovalGrantEffectView = "allow" | "deny";

  interface ApprovalResourceScopeView {
    readonly argumentPattern?: string;
    readonly expiresAt?: string;
    readonly maxUses?: number;
    readonly operation?: string;
    readonly permittedDomains?: readonly string[];
    readonly projectId?: string;
    readonly targetBranch?: string;
    readonly targetOrigin?: string;
    readonly workspaceId?: string;
    readonly worktreePath?: string;
  }

  interface ApprovalGrantView {
    readonly createdAt: string;
    readonly effect: ApprovalGrantEffectView;
    readonly id: string;
    readonly reason?: string;
    readonly revoked?: boolean;
    readonly scope: ApprovalResourceScopeView;
    readonly source: "always" | "once" | "pattern" | "policy" | "session";
    readonly toolName: string;
    readonly useCount: number;
    readonly usesRemaining?: number;
  }

  interface ApprovalRequestView {
    readonly approvalId: string;
    readonly conversationId?: string;
    readonly createdAt: string;
    readonly destination?: string;
    readonly effectClass: "external" | "network" | "write";
    readonly expectedHeadSha?: string;
    readonly fields?: readonly {
      readonly label: string;
      readonly value: string;
    }[];
    readonly nonce: string;
    readonly payloadHash?: string;
    readonly payloadText: string;
    readonly requiresOneTimeApproval?: boolean;
    readonly runId?: string;
    readonly scope?: ApprovalResourceScopeView;
    readonly summary: string;
    readonly title: string;
    readonly toolName: string;
  }

  interface ApprovalSessionRuleView {
    readonly createdAt: string;
    readonly effect?: ApprovalGrantEffectView;
    readonly expiresAt?: string;
    readonly id: string;
    readonly kind: "pattern" | "tool";
    readonly maxUses?: number;
    readonly pattern?: string;
    readonly scope?: ApprovalResourceScopeView;
    readonly toolName: string;
    readonly usesRemaining?: number;
  }

  interface ApprovalBrokerChangeEventView {
    readonly pending: readonly ApprovalRequestView[];
    readonly sessionRules: readonly ApprovalSessionRuleView[];
  }

  interface ProjectDecisionRecordView {
    readonly createdAt: string;
    readonly decision: string;
    readonly id: string;
    readonly projectId: string;
    readonly rationale: string;
    readonly sourceConversationId?: string;
    readonly status: "active" | "superseded";
    readonly title: string;
    readonly updatedAt: string;
  }

  interface SaveProjectDecisionInputView {
    readonly decision: string;
    readonly id?: string;
    readonly projectId?: string;
    readonly rationale: string;
    readonly sourceConversationId?: string;
    readonly status?: "active" | "superseded";
    readonly title: string;
  }

  interface UpdateProjectDecisionInputView {
    readonly decision?: string;
    readonly decisionId: string;
    readonly rationale?: string;
    readonly status?: "active" | "superseded";
    readonly summary?: string;
    readonly title?: string;
  }

  interface ScheduleRunLogView {
    readonly attemptCount: number;
    readonly completedAt?: string;
    readonly conversationId?: string;
    readonly costUsdCents: number;
    readonly durationMs: number;
    readonly errorCode?: string;
    readonly errorMessage?: string;
    readonly occurrenceAt: string;
    readonly outputSummary?: string;
    readonly plainEnglishSummary: string;
    readonly runId: string;
    readonly scheduleId: string;
    readonly scheduleName: string;
    readonly startedAt: string;
    readonly status:
      "cancelled" | "completed" | "failed" | "running" | "skipped";
    readonly taskId?: string;
  }

  interface ChatPreflightResultView {
    readonly activeFiles: readonly string[];
    readonly activeInstructionsCount?: number;
    readonly activeMemoriesCount: number;
    readonly activeProjectInstructionsCount?: number;
    readonly activeProviderId?: string;
    readonly activeProviderLabel?: string;
    readonly classification?:
      "confidential" | "internal" | "public" | "restricted";
    readonly classificationReason?: string;
    readonly confidentialRouteBlocked?: boolean;
    readonly estimatedCostUsd?: number;
    readonly estimatedInputCostUsd?: number;
    readonly estimatedTokens: number;
    readonly noAiConnected?: true;
    readonly routeDisplayName?: string;
    readonly routeReason?: string;
    readonly supportsVision?: boolean;
    readonly warnings: readonly string[];
  }

  interface McpServerView {
    readonly allowReadOnlyWithoutAsking?: boolean;
    readonly enabled: boolean;
    readonly envNames: readonly string[];
    readonly error?: string;
    readonly headerNames: readonly string[];
    readonly id: string;
    readonly name: string;
    readonly status: "error" | "off" | "ready" | "waiting" | "needs_reauth";
    readonly target: string;
    readonly tools: readonly string[];
    readonly totalToolCount?: number;
    readonly transport: "http" | "stdio";
  }

  interface McpServerToolDetailView {
    readonly alwaysAsk: boolean;
    readonly description: string;
    readonly destructiveHint: boolean;
    readonly effectClass: "read" | "write";
    readonly enabled: boolean;
    readonly name: string;
    readonly openWorldHint: boolean;
    readonly readOnlyClaim: boolean;
    readonly serverToolName: string;
  }

  interface McpServerInput {
    readonly args?: readonly string[];
    readonly command?: string;
    readonly cwd?: string;
    readonly name: string;
    readonly transport: "http" | "stdio";
    readonly url?: string;
  }

  interface McpRegistryServerView {
    readonly description: string;
    readonly endpointUrl: string;
    readonly id: string;
    readonly name: string;
    readonly repositoryUrl?: string;
    readonly teyrinConnectorId?: string;
    readonly transport: "http";
    readonly verifiedByTeyrin: boolean;
    readonly version?: string;
    readonly websiteUrl?: string;
  }

  interface McpRegistryBrowseResultView {
    readonly cached: boolean;
    readonly error?: string;
    readonly fetchedAt: string;
    readonly filteredOutCount: number;
    readonly offlineFallback: boolean;
    readonly servers: readonly McpRegistryServerView[];
    readonly sourceUrl: string;
  }

  interface WorkStudioEditableControlView {
    readonly cellRef: string;
    readonly currency?: string;
    readonly label: string;
    readonly max: number;
    readonly min: number;
    readonly rowLabel?: string;
    readonly step: number;
    readonly unit?: string;
    readonly value: number;
  }

  interface WorkStudioMetricView {
    readonly currency?: string;
    readonly formattedValue: string;
    readonly id: string;
    readonly label: string;
    readonly numericValue?: number;
    readonly sourceRef: string;
    readonly unit?: string;
    readonly value: number | string;
  }

  interface WorkStudioChartSeriesView {
    readonly currency?: string;
    readonly name: string;
    readonly unit?: string;
    readonly values: readonly (number | null)[];
  }

  interface WorkStudioChartDataView {
    readonly categories: readonly string[];
    readonly series: readonly WorkStudioChartSeriesView[];
    readonly title: string;
  }

  interface WorkStudioDependencyNodeView {
    readonly artifactId?: string;
    readonly fileId?: string;
    readonly format: string;
    readonly id: string;
    readonly kind: "deliverable" | "source";
    readonly label: string;
    readonly revisionId: number;
    readonly sourceHash?: string;
    readonly stale: boolean;
  }

  interface WorkStudioCellDiffView {
    readonly cellRef: string;
    readonly label: string;
    readonly nextValue: number | string | null;
    readonly previousValue: number | string | null;
    readonly sheetName: string;
  }

  interface WorkStudioRevisionView {
    readonly createdAt: string;
    readonly edits: readonly WorkStudioCellDiffView[];
    readonly metrics: readonly WorkStudioMetricView[];
    readonly note?: string;
    readonly revision: number;
    readonly sheetName: string;
    readonly sourceFileId: string;
    readonly sourceHash: string;
    readonly xmlPreview: string;
  }

  interface WorkStudioCompareDiffView {
    readonly cellDiffs: readonly WorkStudioCellDiffView[];
    readonly fromRevision: number;
    readonly metricDiffs: readonly {
      readonly fromFormatted: string;
      readonly label: string;
      readonly numericDelta?: number;
      readonly toFormatted: string;
    }[];
    readonly toRevision: number;
  }

  interface WorkStudioSheetView {
    readonly columns: readonly {
      readonly currency?: string;
      readonly hasNegative: boolean;
      readonly index: number;
      readonly kind: "currency" | "percent" | "number" | "date" | "text";
      readonly missingCount: number;
      readonly name: string;
      readonly nonEmptyCount: number;
      readonly unit?: string;
    }[];
    readonly formulaCount: number;
    readonly name: string;
    readonly rows: readonly (readonly {
      readonly col: number;
      readonly computed: string | number | boolean | null;
      readonly currency?: string;
      readonly editable: boolean;
      readonly formula?: string;
      readonly missing: boolean;
      readonly raw: string | number | boolean | null;
      readonly ref: string;
      readonly row: number;
      readonly unit?: string;
    }[])[];
  }

  interface WorkStudioProjectStateView {
    readonly chart?: WorkStudioChartDataView;
    readonly compare?: WorkStudioCompareDiffView;
    readonly conflictMessage?: string;
    readonly currentRevision: number;
    readonly dependencies: readonly WorkStudioDependencyNodeView[];
    readonly editableControls: readonly WorkStudioEditableControlView[];
    readonly empty: boolean;
    readonly hasSpreadsheet: boolean;
    readonly lastExportErrors?: Readonly<Record<string, string>>;
    readonly metrics: readonly WorkStudioMetricView[];
    readonly nonSpreadsheetFiles: readonly {
      readonly displayName: string;
      readonly fileId: string;
      readonly mediaType: string;
    }[];
    readonly projectId: string;
    readonly projectName: string;
    readonly publishedRevision: number;
    readonly redoAvailable?: boolean;
    readonly revisions: readonly WorkStudioRevisionView[];
    readonly schemaVersion: 1;
    readonly selectedSheetName?: string;
    readonly selectedSourceFileId?: string;
    readonly sheets: readonly WorkStudioSheetView[];
    readonly sourceModifiedExternally: boolean;
    readonly sources: readonly {
      readonly contentHash: string;
      readonly displayName: string;
      readonly fileId: string;
      readonly format: "csv" | "tsv" | "xlsx";
      readonly mediaType: string;
    }[];
    readonly xmlPreview: string;
  }

  interface WorkspaceFileSummaryView {
    readonly conversationId?: string;
    readonly createdAt: string;
    readonly destination: "chat_only" | "workspace_knowledge";
    readonly displayName: string;
    readonly extractionStatus:
      "extracted" | "failed" | "not_requested" | "unsupported";
    /** What was read, in plain words ("100 pages", "3 sheets"). */
    readonly extractionSummary?: string;
    readonly fileId: string;
    readonly mediaType:
      | "application/dxf"
      | "application/epub+zip"
      | "application/pdf"
      | "application/rtf"
      | "application/vnd.oasis.opendocument.presentation"
      | "application/vnd.oasis.opendocument.spreadsheet"
      | "application/vnd.oasis.opendocument.text"
      | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
      | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
      | "application/x-xer"
      | "application/xml"
      | "image/jpeg"
      | "image/png"
      | "image/webp"
      | "message/rfc822"
      | "text/calendar"
      | "text/csv"
      | "text/plain"
      | "text/vcard";
    readonly projectId?: string;
    readonly sizeBytes: number;
    readonly status: "deleted" | "ready";
    readonly updatedAt: string;
  }

  type ConnectorDirectoryCategoryView =
    | "design_data"
    | "developer"
    | "finance_crm"
    | "knowledge"
    | "mail_calendar"
    | "productivity";

  type ConnectorDirectoryKindView =
    "builtin" | "mcp_remote_oauth" | "mcp_remote_token" | "mcp_stdio";

  interface ConnectorDirectoryEntryView {
    readonly args?: readonly string[];
    readonly authHint: string;
    readonly category: ConnectorDirectoryCategoryView;
    readonly command?: string;
    readonly connected?: boolean;
    readonly description: string;
    readonly docsUrl: string;
    readonly endpointUrl?: string;
    readonly id: string;
    readonly kind: ConnectorDirectoryKindView;
    readonly logoKey: string;
    readonly name: string;
    readonly popular?: boolean;
    readonly secretEnvNames?: readonly string[];
    readonly tagline: string;
  }

  interface CompanionStatusView {
    readonly connectedClients: number;
    readonly devices: readonly {
      readonly deviceId: string;
      readonly deviceName: string;
      readonly lastSeenAt: string;
      readonly pairedAt: string;
      readonly platform: "android" | "ios";
      readonly revoked: boolean;
    }[];
    readonly enabled: boolean;
    readonly keepAwake: boolean;
    readonly link:
      "connecting" | "offline" | "online" | "stopped" | "unavailable";
    readonly port: number | null;
    readonly runInTray: boolean;
    readonly running: boolean;
    readonly serverUrl: string | null;
    readonly startWithWindows: boolean;
    /** A copy from the Microsoft Store: only Windows can change it. */
    readonly startsFromWindowsSettings?: true;
    readonly tailscaleDnsName: string | null;
    readonly tailscaleServeActive: boolean;
  }

  interface GoogleOAuthConfigStatusView {
    readonly clientIdPreview?: string;
    readonly hasClientSecret: boolean;
    readonly hasCustomClientId: boolean;
  }

  type ModelScorecardRatingView =
    "Fast" | "Great value" | "Mixed" | "Needs attention" | "Reliable";

  interface ModelScorecardSummaryRowView {
    readonly avgCostUsd: number;
    readonly avgLatencyMs: number;
    readonly avgModelLoadLatencyMs?: number;
    readonly cacheSavingsRatio?: number;
    readonly cancellations?: number;
    readonly contextSamples?: number;
    readonly contextTokensUsed?: number;
    readonly engineId?: string;
    readonly humanInterventions?: number;
    readonly lastUsedAt: string;
    readonly modelId: string;
    readonly modelLabel: string;
    readonly unpricedRequests?: number;
    readonly modelLoadSamples?: number;
    readonly providerId: string;
    readonly rating: ModelScorecardRatingView;
    readonly recoveries?: number;
    readonly regenerations: number;
    readonly reliabilityPct: number;
    readonly repairAttempts?: number;
    readonly requests: number;
    readonly retries: number;
    readonly scopeViolations?: number;
    readonly taskComplexity?: "complex" | "moderate" | "simple";
    readonly toolCalls?: number;
    readonly toolFailures?: number;
    readonly toolReliabilityPct?: number;
    readonly topTaskKinds?: readonly string[];
    readonly totalCostUsd: number;
    readonly totalModelLoadLatencyMs?: number;
    readonly undos: number;
    readonly verifiedFailures?: number;
    readonly verifiedPasses?: number;
    readonly verifiedReliabilityPct?: number;
  }

  interface ConnectorDefinitionView {
    readonly available: boolean;
    readonly canRead: readonly string[];
    readonly cannotDo: readonly string[];
    readonly category:
      | "cloud"
      | "data"
      | "development"
      | "monitoring"
      | "planning"
      | "productivity";
    readonly description: string;
    readonly displayName: string;
    readonly manifestId?: string;
    readonly provider: string;
    readonly setupMethod:
      "api_token" | "oauth_browser" | "oauth_device" | "personal_token";
  }

  interface CatalogueModelView {
    readonly author: string;
    readonly availability: "available" | "deprecated" | "unavailable";
    readonly completionPerMillionTokens?: number;
    readonly contextTokens?: number;
    readonly displayName: string;
    readonly excluded?: boolean;
    readonly modelId: string;
    readonly promptPerMillionTokens?: number;
    readonly selected: boolean;
    readonly supportsImageInput: boolean;
    readonly supportsReasoning: boolean;
    readonly supportsStructuredOutput: boolean;
    readonly supportsToolCalling: boolean;
  }

  type NativeCliSessionProtocolView =
    "acp-stdio" | "claude-stream-json" | "codex-app-server" | "opencode-acp";

  interface NativeCliActiveSessionView {
    readonly activeTurn: boolean;
    readonly conversationId: string;
    readonly createdAt: string;
    readonly lastUsedAt: string;
    readonly model?: string;
    readonly protocol: NativeCliSessionProtocolView;
    readonly providerId:
      | "antigravity-cli"
      | "claude-cli"
      | "codex-cli"
      | "gemini-cli"
      | "opencode-cli";
    readonly sessionId?: string;
    readonly sessionKey: string;
    readonly threadId?: string;
    readonly turnCount: number;
    readonly workspaceRoot: string;
  }

  interface NativeCliCloseResultView {
    readonly closed: number;
    readonly sessions: readonly NativeCliActiveSessionView[];
  }

  interface LocalCliDetectionView {
    /** Teyrin can open the company's own sign-in from a button. */
    readonly canSignIn?: boolean;
    readonly getUrl?: string;
    readonly authStatus?:
      | "authenticated"
      | "expired"
      | "quota_exhausted"
      | "unauthenticated"
      | "unavailable"
      | "unknown";
    readonly authSummary?: string;
    readonly command: string;
    readonly configuredDefaultModel?: string;
    readonly defaultModel?: string;
    readonly disabled?: boolean;
    readonly displayName: string;
    readonly id:
      | "antigravity-cli"
      | "claude-cli"
      | "codex-cli"
      | "gemini-cli"
      | "opencode-cli";
    readonly installHint: string;
    readonly installed: boolean;
    readonly loginHint: string;
    readonly models?: readonly LocalCliModelView[];
    readonly nativeSessionProtocol?: NativeCliSessionProtocolView;
    readonly resolvedSource?: string;
    readonly supportsNativeSession?: boolean;
    readonly version?: string;
  }

  interface OnboardingProviderCardView {
    readonly approved: boolean;
    readonly authStatus:
      | "authenticated"
      | "expired"
      | "quota_exhausted"
      | "unauthenticated"
      | "unavailable"
      | "unknown";
    readonly authSummary: string;
    readonly canSignIn?: boolean;
    readonly command: string;
    readonly confidentialAllowed: boolean;
    readonly defaultModel: string;
    readonly displayName: string;
    readonly getUrl?: string;
    readonly id: string;
    readonly installHint: string;
    readonly installed: boolean;
    readonly kind: "external_harness" | "local" | "subscription";
    readonly loginHint: string;
    readonly modelCount: number;
    readonly resolvedSource?: string;
    readonly statusLabel: string;
    readonly subscriptionRestricted: boolean;
  }

  interface OnboardingStateView {
    readonly apiKeysOptional: true;
    readonly approvedProviders: readonly string[];
    readonly billingAvailable?: boolean;
    readonly completed: boolean;
    readonly configuredApiKeyProviders: readonly string[];
    readonly dismissed: boolean;
    readonly hasTeyrinPlan?: boolean;
    readonly localModelsCount: number;
    readonly providers: readonly OnboardingProviderCardView[];
    readonly shouldPrompt: boolean;
    readonly teyrinFreeModelsEnabled?: boolean;
    readonly unattendedSubscriptionAllowed: boolean;
  }

  type LocalModelServerIdView =
    "jan" | "llama-cpp" | "lm-studio" | "mlx-lm" | "ollama";

  interface DiscoveredLocalModelView {
    readonly id: string;
    readonly label: string;
    readonly parameterBillions?: number;
    readonly running: boolean;
    readonly serverDisplayName: string;
    readonly serverId: LocalModelServerIdView;
    readonly sizeBytes?: number;
    readonly source: "disk" | "server" | "server+disk";
    readonly tier: ModelQualityTierView;
  }

  interface DiscoveredLocalServerView {
    readonly chatCompletionsEndpoint: string;
    readonly displayName: string;
    readonly id: LocalModelServerIdView;
    readonly models: readonly DiscoveredLocalModelView[];
    readonly probeEndpoint: string;
    readonly running: boolean;
    readonly startHint: string;
  }

  interface LocalModelsDiscoveryView {
    readonly diskModels: readonly DiscoveredLocalModelView[];
    readonly models: readonly DiscoveredLocalModelView[];
    readonly scannedAt: string;
    readonly servers: readonly DiscoveredLocalServerView[];
  }

  interface ConfidentialCloudAccessStateView {
    readonly allowedProviders: readonly (
      | "alibaba"
      | "allmodels"
      | "anthropic"
      | "antigravity-cli"
      | "claude-cli"
      | "codex-cli"
      | "deepseek"
      | "gemini-cli"
      | "generic"
      | "google"
      | "minimax"
      | "mistral"
      | "nvidia"
      | "openai"
      | "openrouter"
      | "teyrin"
    )[];
    readonly providers: readonly {
      readonly allowed: boolean;
      readonly configured: boolean;
      readonly id:
        | "alibaba"
        | "allmodels"
        | "anthropic"
        | "antigravity-cli"
        | "claude-cli"
        | "codex-cli"
        | "deepseek"
        | "gemini-cli"
        | "generic"
        | "google"
        | "minimax"
        | "mistral"
        | "nvidia"
        | "openai"
        | "openrouter"
        | "teyrin";
      readonly provider: string;
    }[];
  }

  interface OpenRouterKeyStatusView {
    readonly checkedAt: string;
    readonly configured: boolean;
    readonly diagnostic?: {
      readonly category: string;
      readonly dispatched: boolean;
      readonly httpStatus?: number;
      readonly modelId?: string;
      readonly providerId?: string;
      readonly providerLabel?: string;
      readonly reason: string;
      readonly remedy: string;
      readonly stage?: string;
    };
    readonly isFreeTier?: boolean;
    readonly isProvisioningKey?: boolean;
    readonly limitRemainingUsd?: number;
    readonly limitReset?: "daily" | "monthly" | "weekly" | null;
    readonly limitUsd?: number | null;
    readonly ok: boolean;
    readonly providerId: "openrouter";
    readonly status:
      | "exhausted"
      | "forbidden"
      | "not_configured"
      | "rate_limited"
      | "unauthorised"
      | "unavailable"
      | "valid";
    readonly usageDailyUsd?: number;
    readonly usageMonthlyUsd?: number;
    readonly usageUsd?: number;
    readonly usageWeeklyUsd?: number;
  }

  interface CatalogueView {
    readonly ceiling?: number;
    readonly defaultModelId?: string;
    readonly excludedModelIds?: readonly string[];
    readonly fetchedAt?: string;
    readonly fresh: boolean;
    readonly lastRefreshAttemptAt?: string;
    readonly lastRefreshError?: {
      readonly at: string;
      readonly category: string;
      readonly httpStatus?: number;
      readonly reason: string;
      readonly remedy: string;
    };
    readonly liveGenerationHealthy?: boolean;
    readonly models: readonly CatalogueModelView[];
    readonly provenance?: "cached" | "fresh" | "public_fallback";
    readonly providerId: "openrouter";
    readonly retiredSelections: readonly string[];
    readonly selectedModelIds: readonly string[];
    readonly source?: "public_catalogue" | "user_catalogue";
    readonly totalCount?: number;
    readonly truncated?: boolean;
  }

  interface CatalogueFilters {
    readonly includeExcluded?: boolean;
    readonly limit?: number;
    readonly maximumPromptPerMillionTokens?: number;
    readonly minimumContextTokens?: number;
    readonly offset?: number;
    readonly query?: string;
    readonly requiresImageInput?: boolean;
    readonly requiresReasoning?: boolean;
    readonly requiresStructuredOutput?: boolean;
    readonly requiresToolCalling?: boolean;
  }

  interface CatalogueSearchPage {
    readonly hasMore: boolean;
    readonly items: readonly CatalogueModelView[];
    readonly limit: number;
    readonly offset: number;
    readonly total: number;
  }

  interface DeveloperGitHubStateView {
    readonly account?: {
      readonly authType: "oauth_device" | "personal_token";
      readonly connectionId: string;
      readonly connectionStatus:
        | "connected"
        | "degraded"
        | "needs_reauthorisation"
        | "not_configured"
        | "rate_limited"
        | "revoked";
      readonly credentialExpiresAt?: string;
      readonly credentialKind?: "device_access_token" | "fine_grained_pat";
      readonly displayIdentity: string;
      readonly providerPrincipalFingerprint?: string;
      readonly state: "reauthorisation_required" | "revoked" | "signed_in";
    };
    readonly discovery: {
      readonly approvedRepositoryCount: number;
      readonly checkedAt?: string;
      readonly exposedRepositoryCount: number;
      readonly installationCount: number;
      readonly repositoriesPerInstallation: readonly {
        readonly installationFingerprint: string;
        readonly repositoryCount: number;
      }[];
      readonly readableRepositoryCount: number;
      readonly refreshing?: boolean;
      readonly resetAvailable: boolean;
      readonly stale?: boolean;
      readonly state:
        | "degraded"
        | "install_app"
        | "ready"
        | "reauthorise"
        | "select_repositories";
    };
    readonly repositories: readonly {
      readonly approved: boolean;
      readonly available: boolean;
      readonly connectionId: string;
      readonly defaultBranch?: string;
      readonly displayName: string;
      readonly evidence: "complete" | "missing" | "stale";
      readonly grantId?: string;
      readonly lastSuccessfulSyncAt?: string;
      readonly permission: "active" | "unavailable";
      readonly private: boolean;
      readonly projection: "invalid" | "missing" | "present";
      readonly providerRepositoryId: string;
      readonly readable: boolean;
      readonly recovery:
        | "approve"
        | "manage_installation"
        | "none"
        | "reauthorise"
        | "refresh"
        | "refresh_permission"
        | "repair_projection";
    }[];
  }
  interface DeveloperDesktopStateView {
    readonly github: DeveloperGitHubStateView;
    readonly githubRepositories: readonly {
      readonly connectionId: string;
      readonly defaultBranch: string;
      readonly fullName: string;
      readonly private: boolean;
      readonly providerRepositoryId: string;
    }[];
    readonly view: DeveloperWorkspaceViewV1;
  }

  interface GoogleDesktopStateView {
    readonly resources: readonly {
      readonly connectionId: string;
      readonly displayName: string;
      readonly id: string;
      readonly resourceKind: string;
    }[];
  }

  type ConnectorProviderView =
    | "cloudflare"
    | "github"
    | "google"
    | "microsoft"
    | "notion"
    | "sentry"
    | "supabase";

  type ConnectorLifecycleView =
    | "authenticating"
    | "connectable"
    | "connected_no_resources"
    | "degraded"
    | "ready"
    | "reconnect_required"
    | "revoked"
    | "selecting_resources"
    | "stale"
    | "syncing"
    | "unavailable";

  /** One record per connected account, with one status (main owns it). */
  interface ConnectionSummaryView {
    readonly connectionId: string;
    readonly detail?: string;
    readonly displayIdentity: string;
    readonly lastSyncedAt?: string;
    readonly lifecycle: ConnectorLifecycleView;
    readonly provider: ConnectorProviderView;
    readonly resources: readonly {
      readonly displayName: string;
      readonly id: string;
      readonly kind: string;
    }[];
    readonly status: "connected" | "error" | "needs_reauth";
  }

  /**
   * What the Models screen is given about routes.
   *
   * Named rather than written inline at each call site: it was repeated four
   * times, and a field added to one copy silently disagreed with the others.
   */
  interface FounderProviderStateView {
    readonly configured: boolean;
    readonly disabledProviders?: readonly string[];
    readonly endpoint: string;
    readonly model: string;
    readonly profiles: readonly {
      readonly configured: boolean;
      readonly configuredDefaultModel?: string;
      readonly disabled?: boolean;
      readonly endpoint: string;
      readonly guidance: {
        readonly capabilities: readonly ("chat" | "local" | "research")[];
        readonly description: string;
        readonly recommendedFor: string;
      };
      readonly id:
        | "alibaba"
        | "allmodels"
        | "anthropic"
        | "antigravity-cli"
        | "claude-cli"
        | "codex-cli"
        | "deepseek"
        | "gemini-cli"
        | "generic"
        | "google"
        | "minimax"
        | "mistral"
        | "nvidia"
        | "ollama"
        | "openai"
        | "openrouter"
        | "teyrin";
      readonly local: boolean;
      readonly model: string;
      readonly modelEntries?: readonly {
        readonly id: string;
        readonly isDefault?: boolean;
        readonly label: string;
        /** US dollars per million tokens, when the price is known. */
        readonly price?: { readonly input: number; readonly output: number };
        readonly tier?: ModelQualityTierView;
      }[];
      readonly models: readonly string[];
      readonly modelsFetchedAt?: string;
      readonly provider: string;
      readonly requiresCredential: boolean;
    }[];
    readonly provider: string;
    readonly researchConfigured: boolean;
  }

  type ExecutionEngineIdView =
    | "antigravity-cli"
    | "claude-cli"
    | "codex-cli"
    | "gemini-cli"
    | "native"
    | "opencode";

  type ReasoningEffortView = "default" | "high" | "low" | "medium" | "xhigh";

  type TaskRouteTopologyViewV1 =
    "direct" | "specialist" | "planned_sequential" | "parallel_team";

  type TaskRouteDomainViewV1 =
    "general" | "coding" | "research" | "documents" | "browser" | "automation";

  type TaskRouteStageViewV1 =
    | "user_override"
    | "deterministic"
    | "local_context"
    | "background_classifier";

  interface TaskRouteDecisionViewV1 {
    readonly version: "task-route-v1";
    readonly resolvedMode: "ask" | "plan" | "build" | "orchestrate";
    readonly topology: TaskRouteTopologyViewV1;
    readonly domain: TaskRouteDomainViewV1;
    readonly stage: TaskRouteStageViewV1;
    readonly confidence: number;
    readonly readOnlyCeiling: boolean;
    readonly decomposabilityScore: number;
    readonly reason: string;
    readonly walletHint?: "local" | "subscription" | "api";
  }

  interface RegionalPreferencesView {
    readonly schemaVersion: 1;
    readonly unitSystem: "auto" | "metric" | "uk" | "us";
    readonly regionCountry: string;
    readonly currencyDisplay: "AUD" | "AUTO" | "CAD" | "EUR" | "GBP" | "USD";
    readonly dateFormat: "auto" | "dmy" | "iso" | "mdy";
  }

  interface WorkforcePolicyView {
    readonly version: 1;
    readonly taskBudgetEnabled?: boolean;
    readonly maxTaskBudgetUsd: number;
    readonly autoEscalate: boolean;
    readonly parallelExecution: boolean;
    readonly autoStartSmallPlanUsd: number;
    readonly currencyDisplay: "GBP" | "USD";
  }

  interface OrchestrationRouteChoiceView {
    readonly engineId?: ExecutionEngineIdView;
    readonly locked?: boolean;
    readonly model: string;
    readonly providerId: string;
    readonly reasoningEffort?: ReasoningEffortView;
  }

  interface OrchestrationRoutesStateView {
    readonly models: readonly {
      readonly label: string;
      readonly model: string;
      readonly providerId: string;
      readonly tier: ModelQualityTierView;
    }[];
    readonly routes: {
      readonly architect?: OrchestrationRouteChoiceView;
      readonly background?: OrchestrationRouteChoiceView;
      readonly cloudEscalation?: OrchestrationRouteChoiceView;
      readonly localWorker?: OrchestrationRouteChoiceView;
      readonly reviewer?: OrchestrationRouteChoiceView;
      readonly research?: OrchestrationRouteChoiceView;
      readonly repair?: OrchestrationRouteChoiceView;
      readonly specialist?: OrchestrationRouteChoiceView;
    };
    readonly allowUnknownPricedModels: boolean;
    readonly allowUnknownPricedProviders?: readonly string[];
    readonly concurrency?: "auto" | number;
  }

  interface ChatPublicIdentityV1 {
    readonly attemptId: string;
    readonly conversationId: string;
    readonly requestId: string;
    readonly runId: string;
    readonly streamId: string;
    readonly taskId: string;
  }

  interface ChatStreamControlV1 {
    readonly dispose: () => void;
    readonly identity: ChatPublicIdentityV1;
    readonly stop: () => Promise<boolean>;
  }

  type OrchestrationStageViewV1 =
    | "architecting"
    | "awaiting_merge_approval"
    | "cancelled"
    | "completed"
    | "escalating"
    | "failed"
    | "implementing"
    | "merging"
    | "needs_reconciliation"
    | "needs_verification"
    | "paused"
    | "preparing_worktree"
    | "repairing"
    | "verifying";

  type PersistedChatModeV1 = "ask" | "build" | "orchestrate" | "plan";

  interface OrchestrationAgentActivityViewV1 {
    readonly costUsd?: number;
    readonly currentActivity: string;
    readonly elapsedMs?: number;
    readonly finishedAt?: string;
    readonly id: string;
    readonly label: string;
    readonly modelId?: string;
    readonly providerId?: string;
    readonly recentActions?: readonly string[];
    readonly role:
      | "architect"
      | "cloud_escalation"
      | "local_repair"
      | "local_worker"
      | "merge"
      | "subagent"
      | "verifier";
    readonly startedAt: string;
    readonly status: "completed" | "failed" | "paused" | "queued" | "running";
    readonly stepTitle?: string;
  }

  interface OrchestrationSummaryViewV1 {
    readonly agents?: readonly OrchestrationAgentActivityViewV1[];
    readonly baseBranch?: string;
    readonly canPause?: boolean;
    readonly canResume?: boolean;
    readonly checks?: readonly {
      readonly name: string;
      readonly passed: boolean;
      readonly summary?: string;
    }[];
    readonly cloudEscalated: boolean;
    readonly completedSteps?: number;
    readonly currentStage: string;
    readonly domain?: "coding" | "research" | "documents" | "general";
    readonly elapsedMs?: number;
    readonly escalationReason?: string;
    readonly goal: string;
    readonly goalRunId?: string;
    readonly goalSteps?: readonly {
      readonly id: string;
      readonly title: string;
      readonly status: string;
      readonly providerId?: string;
      readonly modelId?: string;
      readonly workerRole?: string;
      readonly engine?: string;
      readonly lastHeartbeatAt?: string;
      readonly dependencies?: readonly string[];
      readonly health?: "healthy" | "degraded" | "stalled";
      readonly progressNote?: string;
      readonly pausedReason?: string;
      readonly escalations?: number;
      readonly handoffNotesCount?: number;
    }[];
    readonly lastSteeringNote?: string;
    readonly localAttempts: number;
    readonly maxLocalRepairAttempts: number;
    readonly maxSpendUsd: number;
    readonly mergeCommitSha?: string;
    readonly pausedReason?: string;
    readonly prerequisiteMissing?: string;
    readonly reconciliationPendingCount?: number;
    readonly repairAttempts?: number;
    readonly reviewerModelLabel?: string;
    readonly maxStepAttempts?: number;
    readonly runUntilComplete?: boolean;
    readonly steeringCount?: number;
    readonly stepAttempt?: number;
    readonly spentUsd: number;
    readonly status: OrchestrationStageViewV1;
    readonly totalSteps?: number;
    readonly verificationPassed?: boolean;
    readonly verificationSummary?: string;
    readonly walletSummary?: string;
    readonly workPackageId: string;
    readonly worktreeBranch?: string;
  }

  interface FounderConversationRunView {
    readonly artifacts: readonly DesktopArtifactView[];
    readonly assistantMessageId?: string;
    readonly attemptId: string;
    readonly author?: PersistedRunAuthorV1;
    readonly chatMode?: PersistedChatModeV1;
    readonly citations: readonly {
      readonly checksum?: string;
      readonly classification: string;
      readonly locator: string;
      readonly sourceId?: string;
      readonly title: string;
      readonly versionId?: string;
    }[];
    readonly errorMessage?: string;
    readonly memorySaved?: readonly MemorySavedTelemetryView[];
    readonly memoryUsed?: readonly MemoryUsedTelemetryView[];
    readonly orchestration?: OrchestrationSummaryViewV1;
    readonly parentMessageId?: string;
    readonly partialText: string;
    readonly partialTextTruncated: boolean;
    readonly route?: PersistedRunRouteV1;
    readonly routeDecision?: TaskRouteDecisionViewV1;
    readonly runId: string;
    readonly safeErrorCode?: string;
    readonly thinking?: string;
    readonly toolSteps?: readonly PersistedToolStepV1[];
    readonly unavailableSourceCount: number;
    /** Which model answered and what it cost. */
    readonly usage?: {
      readonly completionTokens: number;
      readonly costCompleteness?: "complete" | "free" | "partial" | "unknown";
      readonly costUsd?: number;
      readonly hasUnpricedUsage?: boolean;
      readonly model: string;
      readonly promptTokens: number;
      readonly provider: string;
      readonly unpricedRounds?: number;
    };
    readonly userEventId?: string;
    readonly userMessageId?: string;
    readonly verificationReason?: string;
    readonly verificationStatus?: "incomplete" | "needs_verification";
    readonly status:
      | "abandoned"
      | "active"
      | "completed"
      | "reconciliation_required"
      | "retryable";
  }

  interface MissionControlStepView {
    readonly stepId: string;
    readonly title: string;
    readonly status: string;
    readonly health?: string;
    readonly workerRole?: string;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly engine?: string;
    readonly dependencies?: readonly string[];
    readonly branch?: string;
    readonly commitSha?: string;
    readonly progressNote?: string;
    readonly pausedReason?: string;
    readonly startedAt?: string;
    readonly completedAt?: string;
  }

  interface MissionControlCampaignView {
    readonly goalRunId: string;
    readonly conversationId?: string;
    readonly projectId?: string;
    readonly title: string;
    readonly status: string;
    readonly activeConcurrency: number;
    readonly maxConcurrency: number;
    readonly spentUsd: number;
    readonly reservedUsd: number;
    readonly budgetUsd: number;
    readonly baseBranch?: string;
    readonly baseHeadSha?: string;
    readonly verifiedCommitSha?: string;
    readonly worktreeBranch?: string;
    readonly verificationPassed?: boolean;
    readonly verificationSummary?: string;
    readonly worktreeMissing?: boolean;
    readonly steps: readonly MissionControlStepView[];
    readonly updatedAt: string;
  }

  interface MissionControlResourcePressureView {
    readonly pressureLevel: string;
    readonly highSwap: boolean;
    readonly heavyBuildActive: boolean;
    readonly loadedModelId?: string;
    readonly maxLocalConcurrent: number;
  }

  interface MissionControlSnapshotView {
    readonly campaigns: readonly MissionControlCampaignView[];
    readonly resourcePressure?: MissionControlResourcePressureView;
  }

  interface MissionControlDiffFileView {
    readonly path: string;
    readonly status: string;
    readonly additions: number;
    readonly deletions: number;
  }

  interface MissionControlDiffView {
    readonly goalRunId: string;
    readonly baseHeadSha?: string;
    readonly verifiedCommitSha?: string;
    readonly files: readonly MissionControlDiffFileView[];
    readonly diffText: string;
    readonly truncated: boolean;
  }

  interface ExternalRoutingPriorSummaryView {
    readonly agenticIndex?: number;
    readonly canonicalKey: string;
    readonly codingIndex?: number;
    readonly codingRank?: number;
    readonly codingShare?: number;
    readonly intelligenceIndex?: number;
    readonly modelSlug: string;
    readonly outputTokensPerSecond?: number;
    readonly overallRank?: number;
    readonly providerSlug?: string;
    readonly sources: readonly (
      "openrouter_rankings" | "artificial_analysis"
    )[];
  }

  interface ExternalRoutingPriorsSourceStatusView {
    readonly count?: number;
    readonly error?: string;
    readonly status: "error" | "ok" | "skipped" | "unconfigured";
    readonly updatedAt?: string;
  }

  interface ExternalRoutingPriorsStatusView {
    readonly attribution: string;
    readonly enabled: boolean;
    readonly expiresAt?: string;
    readonly fetchedAt?: string;
    readonly fresh: boolean;
    readonly hasArtificialAnalysisKey: boolean;
    readonly hasOpenRouterKey: boolean;
    readonly sources: {
      readonly artificialAnalysis: ExternalRoutingPriorsSourceStatusView;
      readonly openRouterRankings: ExternalRoutingPriorsSourceStatusView;
    };
    readonly topCodingModels: readonly ExternalRoutingPriorSummaryView[];
    readonly totalEntries: number;
  }

  interface BrowserChromeStateView {
    readonly connected: boolean;
    readonly problem?: string;
  }

  interface BrowserPaneStateView {
    readonly canGoBack: boolean;
    readonly canGoForward: boolean;
    readonly controlled: boolean;
    readonly problem?: string;
    readonly tabs: readonly {
      readonly active: boolean;
      readonly id: string;
      readonly loading: boolean;
      readonly title: string;
      readonly url: string;
    }[];
  }

  type BrowserPaneActionView =
    | { readonly kind: "back" | "forward" | "new_tab" | "reload" | "stop" }
    | { readonly kind: "close_tab" | "select_tab"; readonly tab: string }
    | { readonly kind: "navigate"; readonly url: string };

  interface Window {
    readonly teyrin?: {
      readonly browserChrome?: {
        readonly copyCode: () => Promise<void>;
        readonly disconnect: () => Promise<void>;
        readonly getState: () => Promise<BrowserChromeStateView>;
        readonly onChanged: (
          listener: (state: BrowserChromeStateView) => void,
        ) => () => void;
        readonly showExtension: () => Promise<{
          readonly folder: string;
        } | void>;
      };
      readonly browserPane?: {
        readonly act: (
          action: BrowserPaneActionView,
        ) => Promise<BrowserPaneStateView>;
        readonly getState: () => Promise<BrowserPaneStateView>;
        readonly onChanged: (
          listener: (state: BrowserPaneStateView) => void,
        ) => () => void;
        readonly pickElement: () => Promise<string | null>;
        readonly setBounds: (
          bounds: {
            readonly height: number;
            readonly width: number;
            readonly x: number;
            readonly y: number;
          } | null,
        ) => Promise<void>;
      };
      /** The photo for a card, for a page the answer used, or null. */
      readonly cardPhoto?: (url: string) => Promise<string | null>;
      /** The shapes in one square of Teyrin's own map, or null without it. */
      readonly mapShapes?: (tile: {
        readonly x: number;
        readonly y: number;
        readonly z: number;
      }) => Promise<Uint8Array | null>;
      /** One square of the map in an answer, or null when it is unavailable. */
      readonly mapTile?: (tile: {
        readonly x: number;
        readonly y: number;
        readonly z: number;
      }) => Promise<string | null>;
      readonly openExternal?: (
        url: string,
      ) => Promise<{ readonly opened: boolean }>;
      readonly developer: {
        readonly connectCloudflare: (input: {
          readonly accountId: string;
        }) => Promise<DeveloperDesktopStateView>;
        readonly connectGitHub: () => Promise<DeveloperDesktopStateView>;
        readonly connectGitHubWithBrowser: () => Promise<DeveloperDesktopStateView>;
        readonly onDeviceCode: (
          listener: (code: {
            readonly userCode: string;
            readonly verificationUri: string;
          }) => void,
        ) => () => void;
        readonly onInstallRequired: (
          listener: (input: { readonly url: string }) => void,
        ) => () => void;
        readonly copyGitHubDiagnosis: () => Promise<string>;
        readonly resetGitHubConnection: () => Promise<DeveloperDesktopStateView>;
        readonly connectionHealth: () => Promise<
          Readonly<{
            readonly github:
              "install_app" | "reauthorize" | "select_repositories" | null;
          }>
        >;
        readonly manageGitHubInstallation: () => Promise<{
          readonly opened: true;
        }>;
        readonly signInMethods: () => Promise<
          Readonly<
            Record<string, { readonly kind: string; readonly reason?: string }>
          >
        >;
        readonly connectNotion: (input?: {
          readonly displayName?: string;
          readonly rootId?: string;
        }) => Promise<DeveloperDesktopStateView>;
        readonly connectSentry: (input: {
          readonly organisationSlug: string;
          readonly projectSlug: string;
        }) => Promise<DeveloperDesktopStateView>;
        readonly connectSupabase: (input: {
          readonly projectRef: string;
        }) => Promise<DeveloperDesktopStateView>;
        readonly disconnect: (
          connectionId: string,
        ) => Promise<DeveloperDesktopStateView>;
        readonly getState: () => Promise<DeveloperDesktopStateView>;
        readonly refreshState: () => Promise<DeveloperDesktopStateView>;
        readonly grantGitHubRepository: (input: {
          readonly connectionId: string;
          readonly providerRepositoryId: string;
          readonly ref?: string;
        }) => Promise<DeveloperDesktopStateView>;
        readonly sync: (input: {
          readonly connectionId: string;
          readonly grantId: string;
        }) => Promise<DeveloperDesktopStateView>;
      };
      readonly connectors: {
        readonly catalogue: () => Promise<readonly ConnectorDefinitionView[]>;
        readonly directory?: () => Promise<
          readonly ConnectorDirectoryEntryView[]
        >;
        readonly getClaudeCliMcp: () => Promise<{
          readonly cliInstalled: boolean;
          readonly complianceNotice: string;
          readonly connectors: readonly {
            readonly name: string;
            readonly status: string;
            readonly transport?: string;
          }[];
          readonly enabled: boolean;
          readonly error?: string;
        }>;
        readonly onOpen?: (
          listener: (payload: { readonly connectionId: string }) => void,
        ) => () => void;
        readonly setClaudeCliMcp: (enabled: boolean) => Promise<{
          readonly cliInstalled: boolean;
          readonly complianceNotice: string;
          readonly connectors: readonly {
            readonly name: string;
            readonly status: string;
            readonly transport?: string;
          }[];
          readonly enabled: boolean;
          readonly error?: string;
        }>;
      };
      readonly companion?: {
        readonly configureTailscale: () => Promise<{
          readonly message: string;
          readonly ok: boolean;
          readonly serveCommand: string;
          readonly serverUrl: string | null;
          readonly status: CompanionStatusView;
        }>;
        /** "link" is for pasting: it lasts ten minutes, not two. */
        readonly createPairing: (
          input?:
            | "link"
            | {
                readonly includeCloudHandoff?: boolean;
                readonly purpose?: "link" | "qr";
              },
        ) => Promise<{
          readonly expiresAt: string;
          readonly qrPath: string;
          readonly qrViewBoxSize: number;
          readonly serverUrl: string;
          readonly uri: string;
        }>;
        readonly getStatus: () => Promise<CompanionStatusView>;
        readonly onSync: (listener: (event: unknown) => void) => () => void;
        readonly revokeDevice: (
          deviceId: string,
        ) => Promise<CompanionStatusView>;
        readonly setConfig: (config: {
          readonly enabled?: boolean;
          readonly keepAwake?: boolean;
          readonly linkEnabled?: boolean;
          readonly port?: number;
          readonly runInTray?: boolean;
          readonly startWithWindows?: boolean;
        }) => Promise<CompanionStatusView>;
      };
      readonly google: {
        /** With enterSecret, the secret is typed in the secure key window. */
        readonly configureOAuth?: (input: {
          readonly clientId: string;
          readonly enterSecret?: boolean;
        }) => Promise<GoogleOAuthConfigStatusView>;
        readonly connect: () => Promise<GoogleDesktopStateView>;
        readonly disconnect: (
          connectionId: string,
        ) => Promise<GoogleDesktopStateView>;
        readonly discover: (
          connectionId: string,
        ) => Promise<GoogleDesktopStateView>;
        readonly getState: () => Promise<GoogleDesktopStateView>;
        readonly oauthStatus?: () => Promise<GoogleOAuthConfigStatusView>;
        readonly refresh: () => Promise<GoogleDesktopStateView>;
        readonly grant: (input: {
          readonly connectionId: string;
          readonly resourceOptionId: string;
        }) => Promise<GoogleDesktopStateView>;
        readonly sync: (input: {
          readonly connectionId: string;
          readonly grantId: string;
        }) => Promise<GoogleDesktopStateView>;
      };
      readonly models: {
        readonly catalogue: () => Promise<CatalogueView>;
        readonly checkOpenRouterKeyStatus?: () => Promise<OpenRouterKeyStatusView>;
        readonly confidentialAccess?: {
          readonly get: () => Promise<ConfidentialCloudAccessStateView>;
          readonly set: (input: {
            readonly allowed: boolean;
            readonly providerId: string;
          }) => Promise<ConfidentialCloudAccessStateView>;
        };
        readonly listLocalClis?: (
          refresh?: boolean,
        ) => Promise<readonly LocalCliDetectionView[]>;
        readonly discoverLocalModels?: (
          refresh?: boolean,
        ) => Promise<LocalModelsDiscoveryView>;
        readonly recordComparison?: (input: {
          readonly costUsd?: number;
          readonly latencyMs?: number;
          readonly modelId?: string;
          readonly modelLabel?: string;
          readonly providerId?: string;
          readonly taskKind?: string;
          readonly winnerModelValue?: string;
        }) => Promise<readonly ModelScorecardSummaryRowView[]>;
        readonly resetScorecard?: () => Promise<void>;
        readonly scorecard?: () => Promise<
          readonly ModelScorecardSummaryRowView[]
        >;
        readonly externalPriors?: {
          readonly get: () => Promise<ExternalRoutingPriorsStatusView>;
          readonly refresh: () => Promise<ExternalRoutingPriorsStatusView>;
          /** Opens Teyrin's secure key window to add or replace the key. */
          readonly enterArtificialAnalysisKey: () => Promise<ExternalRoutingPriorsStatusView>;
          readonly removeArtificialAnalysisKey: () => Promise<ExternalRoutingPriorsStatusView>;
          readonly setEnabled: (input: {
            readonly enabled: boolean;
          }) => Promise<ExternalRoutingPriorsStatusView>;
        };
        readonly setAutoRoutingMode?: (
          mode: AutoRoutingModeView,
        ) => Promise<RouteTableStateView>;
        readonly setRoutingPreset?: (
          preset: RoutingPresetView,
        ) => Promise<RouteTableStateView>;
        readonly routingConfig?: {
          readonly get: () => Promise<{
            readonly approach: "auto" | "custom" | "manual";
            readonly customFallbacks: readonly {
              readonly model: string;
              readonly providerId: string;
            }[];
            readonly customRoles: Readonly<
              Record<
                string,
                { readonly model: string; readonly providerId: string }
              >
            >;
            readonly manualFallbackAllowed: boolean;
            readonly manualSelection?: {
              readonly model: string;
              readonly providerId: string;
            } | null;
            readonly preset: "balanced" | "economy" | "maximum";
            readonly shadowModeEnabled: boolean;
            readonly shadowSummary?: {
              readonly divergenceCount: number;
              readonly totalObserved: number;
            };
          }>;
          readonly set: (input: {
            readonly approach?: "auto" | "custom" | "manual";
            readonly customFallbacks?: readonly {
              readonly model: string;
              readonly providerId: string;
            }[];
            readonly customRoles?: Readonly<
              Record<
                string,
                { readonly model: string; readonly providerId: string }
              >
            >;
            readonly manualFallbackAllowed?: boolean;
            readonly manualSelection?: {
              readonly model: string;
              readonly providerId: string;
            } | null;
            readonly preset?: "balanced" | "economy" | "maximum";
            readonly shadowModeEnabled?: boolean;
          }) => Promise<{
            readonly approach: "auto" | "custom" | "manual";
            readonly customFallbacks: readonly {
              readonly model: string;
              readonly providerId: string;
            }[];
            readonly customRoles: Readonly<
              Record<
                string,
                { readonly model: string; readonly providerId: string }
              >
            >;
            readonly manualFallbackAllowed: boolean;
            readonly manualSelection?: {
              readonly model: string;
              readonly providerId: string;
            } | null;
            readonly preset: "balanced" | "economy" | "maximum";
            readonly shadowModeEnabled: boolean;
            readonly shadowSummary?: {
              readonly divergenceCount: number;
              readonly totalObserved: number;
            };
          }>;
        };
        readonly qualification?: {
          readonly list: () => Promise<readonly Record<string, unknown>[]>;
          readonly rollback: (input: {
            readonly modelId: string;
            readonly providerId: string;
            readonly reason?: string;
          }) => Promise<{
            readonly found: boolean;
            readonly records: readonly Record<string, unknown>[];
          }>;
        };
        readonly setLocalCliDefaultModel?: (input: {
          readonly model: string | null;
          readonly providerId:
            | "antigravity-cli"
            | "claude-cli"
            | "codex-cli"
            | "gemini-cli"
            | "opencode-cli";
        }) => Promise<readonly LocalCliDetectionView[]>;
        readonly setProviderDefaultModel?: (input: {
          readonly model: string;
          readonly providerId: string;
        }) => Promise<FounderProviderStateView>;
        readonly refresh: () => Promise<CatalogueView>;
        readonly refreshProvider?: (
          providerId?: string,
        ) => Promise<FounderProviderStateView>;
        readonly search: (
          filters: CatalogueFilters,
        ) => Promise<readonly CatalogueModelView[]>;
        readonly searchPage?: (
          filters: CatalogueFilters,
        ) => Promise<CatalogueSearchPage>;
        readonly select: (input: {
          readonly defaultModelId?: string;
          readonly modelIds: readonly string[];
        }) => Promise<CatalogueView>;
        readonly setExcluded?: (input: {
          readonly defaultModelId?: string;
          readonly excludedModelIds: readonly string[];
        }) => Promise<CatalogueView>;
        readonly setProviderExcluded?: (input: {
          readonly excludedModelIds: readonly string[];
          readonly providerId: string;
        }) => Promise<FounderProviderStateView>;
        readonly evalPolicy?: {
          readonly get: () => Promise<{
            readonly enabled: boolean;
            readonly maxCycleBudgetUsd: number;
            readonly maxWeeklyBudgetUsd: number;
          }>;
          readonly set: (input: {
            readonly enabled?: boolean;
            readonly maxCycleBudgetUsd?: number;
            readonly maxWeeklyBudgetUsd?: number;
          }) => Promise<{
            readonly enabled: boolean;
            readonly maxCycleBudgetUsd: number;
            readonly maxWeeklyBudgetUsd: number;
          }>;
        };
        readonly runAutonomousEval?: (input?: {
          readonly maxCandidatesPerRun?: number;
          readonly triggeredBy?: "automatic" | "owner";
        }) => Promise<{
          readonly candidatesEvaluated: readonly {
            readonly evaluatedProbes: number;
            readonly model: string;
            readonly passedProbes: number;
            readonly providerId: string;
            readonly spentUsd: number;
            readonly stoppedByBudget: boolean;
          }[];
          readonly skippedReason?: string;
          readonly spentUsd: number;
        }>;
        readonly optimizeRoles?: () => Promise<{
          readonly result: {
            readonly skippedLockedRoles: readonly string[];
            readonly skippedPinnedRoles: readonly string[];
            readonly updatedRoles: readonly string[];
          };
          readonly state: OrchestrateRoutesStateView;
        }>;
        readonly getWorkforcePolicy?: () => Promise<WorkforcePolicyView>;
        readonly setWorkforcePolicy?: (
          patch: Partial<Omit<WorkforcePolicyView, "version">>,
        ) => Promise<WorkforcePolicyView>;
      };
      readonly preferences?: {
        readonly getRegional?: () => Promise<RegionalPreferencesView>;
        readonly setRegional?: (
          patch: Partial<Omit<RegionalPreferencesView, "schemaVersion">>,
        ) => Promise<RegionalPreferencesView>;
      };
      readonly onboarding?: {
        readonly getState: () => Promise<OnboardingStateView>;
        readonly refresh: () => Promise<OnboardingStateView>;
        readonly signIn?: (providerId: string) => Promise<void>;
        readonly complete: (input: {
          readonly approvedProviders?: readonly string[];
          readonly confidentialCloudProviders?: readonly string[];
          readonly dismiss?: boolean;
        }) => Promise<OnboardingStateView>;
      };
      readonly cliSessions?: {
        readonly close: (input?: {
          readonly all?: boolean;
          readonly sessionKey?: string;
        }) => Promise<NativeCliCloseResultView>;
        readonly list: () => Promise<readonly NativeCliActiveSessionView[]>;
      };
      readonly localResources?: {
        readonly prepareHeavyBuild: (input?: {
          readonly cooldownMs?: number;
          readonly force?: boolean;
          readonly forcePauseLima?: boolean;
          readonly kind?: "android_emulator" | "custom" | "gradle" | "xcode";
          readonly label?: string;
        }) => Promise<LocalResourcesHeavyBuildResultView>;
        readonly setExternalStorageRoot: (
          externalRootPath: string | null,
        ) => Promise<LocalResourceStatusGlobalView>;
        readonly status: () => Promise<LocalResourceStatusGlobalView>;
      };
      readonly privateDetails?: {
        readonly list: () => Promise<readonly PrivateDetailView[]>;
        readonly remove: (
          label: string,
        ) => Promise<readonly PrivateDetailView[]>;
        readonly save: (detail: {
          readonly label: string;
          readonly value: string;
        }) => Promise<readonly PrivateDetailView[]>;
      };
      readonly computerControl?: {
        readonly getSettings?: () => Promise<ComputerControlSettingsView>;
        readonly setSettings?: (
          settings: ComputerControlSettingsView,
        ) => Promise<ComputerControlSettingsView>;
        readonly permissions?: () => Promise<ComputerPermissionsView>;
        readonly openPermissionSettings?: (
          permission: "accessibility" | "screenRecording",
        ) => Promise<void>;
        readonly state: () => Promise<ComputerControlStateGlobalView>;
        readonly stop: () => Promise<void>;
      };
      readonly agents?: {
        readonly addMemory: (
          agentId: string,
          input: { readonly content: string; readonly projectId?: string },
        ) => Promise<PersistentAgentMemoryView>;
        readonly chiefOfStaffReview: (
          agentId?: string,
        ) => Promise<ChiefOfStaffBriefingView>;
        readonly getLatestBriefing?: () => Promise<ChiefOfStaffBriefingView | null>;
        readonly approveProposal?: (proposalId: string) => Promise<{
          readonly blockedReason?: string;
          readonly error?: string;
          readonly ok: boolean;
          readonly result?: PersistentAgentRunResultView;
          readonly resultId?: string;
          readonly status:
            | "completed"
            | "blocked"
            | "interrupted"
            | "failed"
            | "already_claimed"
            | "already_decided"
            | "not_found";
          readonly summary: string;
          readonly targetAgentName: string;
        }>;
        readonly hideProposalResult?: (
          proposalId: string,
        ) => Promise<ChiefOfStaffBriefingView | null>;
        readonly dismissProposal?: (
          proposalId: string,
        ) => Promise<ChiefOfStaffBriefingView | null>;
        readonly create: (
          input: CreatePersistentAgentInput,
        ) => Promise<PersistentAgentProfileView>;
        readonly delegate: (input: {
          readonly approvedByOwner: boolean;
          readonly objective: string;
          readonly parentAgentId: string;
          readonly targetAgentId: string;
        }) => Promise<PersistentAgentRunResultView>;
        readonly delete: (
          agentId: string,
        ) => Promise<{ readonly deleted: boolean }>;
        readonly deleteMemory: (
          agentId: string,
          memoryId: string,
        ) => Promise<{ readonly deleted: boolean }>;
        readonly list: () => Promise<readonly PersistentAgentProfileView[]>;
        readonly listActivity: (
          agentId?: string,
        ) => Promise<readonly PersistentAgentActivityView[]>;
        readonly listMemories: (
          agentId: string,
        ) => Promise<readonly PersistentAgentMemoryView[]>;
        readonly pause: (
          agentId: string,
        ) => Promise<PersistentAgentProfileView>;
        readonly pauseAll: () => Promise<{ readonly pausedCount: number }>;
        readonly resume: (
          agentId: string,
        ) => Promise<PersistentAgentProfileView>;
        readonly revokePermissions: (
          agentId: string,
        ) => Promise<PersistentAgentProfileView>;
        readonly run: (
          agentId: string,
          objective: string,
        ) => Promise<PersistentAgentRunResultView>;
        readonly templates: () => Promise<
          readonly PersistentAgentTemplateView[]
        >;
        readonly update: (
          agentId: string,
          patch: UpdatePersistentAgentInput,
        ) => Promise<PersistentAgentProfileView>;
      };
      readonly actions: {
        readonly approve: (
          actionId: string,
        ) => Promise<readonly FounderActionView[]>;
        readonly cancel: (
          actionId: string,
        ) => Promise<readonly FounderActionView[]>;
        readonly list: () => Promise<readonly FounderActionView[]>;
      };
      readonly artifact: {
        readonly listProject?: (
          projectId: string,
        ) => Promise<readonly DesktopArtifactView[]>;
        readonly createProjectBrief: (input: {
          readonly nextSteps: string;
          readonly overview: string;
          readonly priorities: readonly string[];
          readonly title: string;
        }) => Promise<readonly DesktopArtifactView[]>;
        readonly list: () => Promise<readonly DesktopArtifactView[]>;
        readonly listPreviewPages?: (
          artifactIdOrPath: string,
        ) => Promise<readonly ArtifactPreviewPageView[]>;
        readonly open: (input: {
          readonly artifactId: string;
          readonly versionId: string;
        }) => Promise<{ readonly status: "cancelled" | "opened" }>;
        readonly preview?: (artifactId: string) => Promise<{
          readonly artifactId: string;
          readonly dataUrl?: string;
          readonly fileName: string;
          readonly kind:
            | "document"
            | "image"
            | "pdf"
            | "presentation"
            | "spreadsheet"
            | "structured"
            | "xml";
          readonly mimeType: string;
          readonly previewText?: string;
        } | null>;
        readonly save: (input: {
          readonly artifactId: string;
          readonly versionId: string;
        }) => Promise<{ readonly status: "cancelled" | "saved" }>;
        readonly workbook?: (
          artifactId: string,
        ) => Promise<WorkbookPreviewView | null>;
      };
      readonly artifacts?: {
        readonly listPreviewPages: (
          artifactIdOrPath: string,
        ) => Promise<readonly ArtifactPreviewPageView[]>;
      };
      readonly window?: {
        readonly reload?: () => Promise<void>;
        readonly setTitleBarTheme: (
          input: TitleBarThemeInputView,
        ) => Promise<TitleBarThemeResultView>;
        readonly zoom?: (
          action: "in" | "out" | "reset",
        ) => Promise<{ readonly zoomLevel: number }>;
      };
      readonly files: {
        readonly delete: (fileId: string) => Promise<WorkspaceFileSummaryView>;
        readonly import: (input: {
          readonly conversationId?: string;
          readonly destination: "chat_only" | "workspace_knowledge";
        }) => Promise<
          | { readonly status: "cancelled" }
          | {
              readonly conversationId?: string;
              readonly file: WorkspaceFileSummaryView;
              readonly status: "imported";
            }
        >;
        readonly importDropped: (
          file: File,
          input: {
            readonly conversationId?: string;
            readonly destination: "chat_only" | "workspace_knowledge";
          },
        ) => Promise<{
          readonly conversationId?: string;
          readonly file: WorkspaceFileSummaryView;
          readonly status: "imported";
        }>;
        readonly importPastedText?: (input: {
          readonly conversationId?: string;
          readonly destination?: "chat_only" | "workspace_knowledge";
          readonly name?: string;
          readonly text: string;
        }) => Promise<{
          readonly conversationId?: string;
          readonly file: WorkspaceFileSummaryView;
          readonly status: "imported";
        }>;
        readonly importPastedImage?: (input: {
          readonly conversationId?: string;
          readonly dataUrl: string;
          readonly destination?: "chat_only" | "workspace_knowledge";
          readonly mimeType: string;
          readonly name: string;
          readonly projectId?: string;
        }) => Promise<{
          readonly conversationId?: string;
          readonly file: WorkspaceFileSummaryView;
          readonly status: "imported";
        }>;
        readonly list: () => Promise<readonly WorkspaceFileSummaryView[]>;
      };
      readonly workStudio?: {
        readonly apply: (input: {
          readonly createEditedCopy?: boolean;
          readonly edits: readonly {
            readonly cellRef: string;
            readonly sheetName: string;
            readonly value: number | string | null;
          }[];
          readonly forceOverwriteExternalChange?: boolean;
          readonly note?: string;
          readonly projectId: string;
          readonly projectName?: string;
          readonly replaceOriginal?: boolean;
          readonly sourceFileId: string;
        }) => Promise<WorkStudioProjectStateView>;
        readonly load: (input: {
          readonly projectId: string;
          readonly projectName?: string;
          readonly sheetName?: string;
          readonly sourceFileId?: string;
        }) => Promise<WorkStudioProjectStateView>;
        readonly redo?: (input: {
          readonly projectId: string;
          readonly projectName?: string;
          readonly sourceFileId?: string;
        }) => Promise<WorkStudioProjectStateView>;
        readonly regenerate: (input: {
          readonly formats?: readonly (
            "docx" | "pdf" | "pptx" | "xlsx" | "xml"
          )[];
          readonly projectId: string;
          readonly projectName?: string;
          readonly sourceFileId?: string;
        }) => Promise<WorkStudioProjectStateView>;
        readonly reload: (input: {
          readonly projectId: string;
          readonly projectName?: string;
          readonly sourceFileId: string;
        }) => Promise<WorkStudioProjectStateView>;
        readonly undo: (input: {
          readonly projectId: string;
          readonly projectName?: string;
          readonly sourceFileId?: string;
        }) => Promise<WorkStudioProjectStateView>;
      };
      readonly appearance: {
        readonly get: () => Promise<{
          readonly preference: "dark" | "light" | "system";
        }>;
        readonly set: (
          preference: "dark" | "light" | "system",
        ) => Promise<{ readonly preference: "dark" | "light" | "system" }>;
      };
      readonly schedule: {
        readonly create: (
          input: ScheduledTaskInputView,
        ) => Promise<ScheduledTaskView>;
        readonly update?: (input: {
          readonly expectedRevision: number;
          readonly schedule: ScheduledTaskInputView;
          readonly scheduleId: string;
        }) => Promise<ScheduledTaskView>;
        readonly delete: (input: {
          readonly expectedRevision: number;
          readonly idempotencyKey: string;
          readonly scheduleId: string;
        }) => Promise<ScheduledTaskView>;
        readonly list: () => Promise<readonly ScheduledTaskView[]>;
        readonly pause: (input: {
          readonly expectedRevision: number;
          readonly idempotencyKey: string;
          readonly scheduleId: string;
        }) => Promise<ScheduledTaskView>;
        readonly resume: (input: {
          readonly expectedRevision: number;
          readonly idempotencyKey: string;
          readonly scheduleId: string;
        }) => Promise<ScheduledTaskView>;
        readonly runLogs?: (
          scheduleId: string,
          limit?: number,
        ) => Promise<readonly ScheduleRunLogView[]>;
        readonly onOpen?: (
          listener: (payload: { readonly scheduleId: string }) => void,
        ) => () => void;
        readonly runNow: (
          input:
            | string
            | {
                readonly expectedRevision?: number;
                readonly idempotencyKey?: string;
                readonly scheduleId: string;
              },
        ) => Promise<unknown>;
      };
      readonly approvals?: {
        readonly standing?: (
          input:
            | { readonly action: "list" }
            | {
                readonly action: "add";
                readonly toolName: string;
                readonly resource: string;
              }
            | { readonly action: "revoke"; readonly id: string },
        ) => Promise<
          readonly {
            readonly id: string;
            readonly resource: string;
            readonly toolName: string;
          }[]
        >;
        readonly addGrant?: (input: {
          readonly effect?: ApprovalGrantEffectView;
          readonly reason?: string;
          readonly scope?: ApprovalResourceScopeView;
          readonly toolName: string;
        }) => Promise<ApprovalGrantView>;
        readonly clearSessionRules: () => Promise<
          readonly ApprovalSessionRuleView[]
        >;
        readonly decide: (input: {
          readonly approvalId: string;
          readonly commandPattern?: string;
          readonly decision: ApprovalDecisionKindView;
          readonly denyScope?: ApprovalResourceScopeView;
          readonly effect?: ApprovalGrantEffectView;
          readonly expiresAt?: string;
          readonly maxUses?: number;
          readonly nonce: string;
          readonly pattern?: string;
          readonly reason?: string;
          readonly scope?: ApprovalResourceScopeView;
        }) => Promise<{
          readonly pending: readonly ApprovalRequestView[];
          readonly resolved: boolean;
          readonly sessionRules: readonly ApprovalSessionRuleView[];
        }>;
        readonly list: () => Promise<readonly ApprovalRequestView[]>;
        readonly listGrants?: (options?: {
          readonly includeInactive?: boolean;
        }) => Promise<readonly ApprovalGrantView[]>;
        readonly onChanged: (
          listener: (event: ApprovalBrokerChangeEventView) => void,
        ) => () => void;
        readonly revokeGrant?: (grantId: string) => Promise<{
          readonly grants: readonly ApprovalGrantView[];
          readonly revoked: boolean;
        }>;
        readonly sessionRules: () => Promise<
          readonly ApprovalSessionRuleView[]
        >;
      };
      readonly decisions?: {
        readonly delete: (id: string) => Promise<boolean>;
        readonly list: (
          projectId?: string,
        ) => Promise<readonly ProjectDecisionRecordView[]>;
        readonly save: (
          input: SaveProjectDecisionInputView,
        ) => Promise<ProjectDecisionRecordView>;
        readonly update?: (
          input: UpdateProjectDecisionInputView,
        ) => Promise<ProjectDecisionRecordView>;
      };
      readonly chat: {
        readonly stopCurrentRun?: (input: {
          readonly conversationId: string;
          readonly runId: string;
        }) => Promise<boolean>;
        readonly branch?: (input: {
          readonly conversationId: string;
          readonly upToMessageId: string;
        }) => Promise<{
          readonly conversationId: string;
          readonly title: string;
        }>;
        readonly delete: (conversationId: string) => Promise<
          readonly {
            readonly id: string;
            readonly messages: readonly {
              readonly content: string;
              readonly role: "assistant" | "user";
            }[];
            readonly pinned: boolean;
            readonly runs: readonly FounderConversationRunView[];
            readonly title: string;
            readonly updatedAt: string;
          }[]
        >;
        readonly getConversation: (conversationId: string) => Promise<{
          readonly googleWorkspaceIsolated?: boolean;
          readonly id: string;
          readonly messages: readonly {
            readonly chatMode?: PersistedChatModeV1;
            readonly content: string;
            readonly errorMessage?: string;
            readonly id?: string;
            readonly messageId?: string;
            readonly orchestration?: OrchestrationSummaryViewV1;
            readonly parentMessageId?: string;
            readonly role: "assistant" | "user";
            readonly runId?: string;
            readonly verificationReason?: string;
            readonly verificationStatus?: "incomplete" | "needs_verification";
          }[];
          readonly pinned: boolean;
          readonly runs: readonly FounderConversationRunView[];
          readonly title: string;
          readonly updatedAt: string;
        }>;
        readonly listConversations: () => Promise<
          readonly {
            readonly codeWorkspaceId?: string | null;
            readonly googleWorkspaceIsolated?: boolean;
            readonly id: string;
            readonly projectId?: string | null;
            readonly messages: readonly {
              readonly chatMode?: PersistedChatModeV1;
              readonly content: string;
              readonly errorMessage?: string;
              readonly id?: string;
              readonly messageId?: string;
              readonly orchestration?: OrchestrationSummaryViewV1;
              readonly parentMessageId?: string;
              readonly role: "assistant" | "user";
              readonly runId?: string;
              readonly verificationReason?: string;
              readonly verificationStatus?: "incomplete" | "needs_verification";
            }[];
            readonly pinned: boolean;
            readonly runs: readonly FounderConversationRunView[];
            readonly title: string;
            readonly updatedAt: string;
          }[]
        >;
        readonly clearIncognito?: (
          conversationId: string,
        ) => Promise<{ readonly cleared: boolean }>;
        readonly moveToPrivate: (conversationId: string) => Promise<{
          readonly removedConversationId: string;
          readonly vaultConversationId: string;
        }>;
        readonly moveToProject: (
          conversationId: string,
          projectId: string | null,
        ) => Promise<{
          readonly conversationId: string;
          readonly projectId: string | null;
        }>;
        readonly onConversationsChanged?: (
          listener: (event: unknown) => void,
        ) => () => void;
        readonly preflight?: (input: {
          readonly conversationId?: string;
          readonly excludeMemory?: boolean;
          readonly excludedFileIds?: readonly string[];
          readonly hasImages?: boolean;
          readonly incognitoLocalOnly?: boolean;
          readonly modelId?: string;
          readonly pastedImagesCount?: number;
          readonly privacyMode?: "incognito" | "standard" | "vault";
          readonly prompt?: string;
          readonly routeId?:
            | "alibaba"
            | "allmodels"
            | "anthropic"
            | "antigravity-cli"
            | "auto"
            | "claude-cli"
            | "codex-cli"
            | "deepseek"
            | "gemini-cli"
            | "generic"
            | "google"
            | "minimax"
            | "mistral"
            | "nvidia"
            | "ollama"
            | "openai"
            | "openrouter"
            | "teyrin";
          readonly sensitivity?: "confidential" | "internal" | "restricted";
        }) => Promise<ChatPreflightResultView>;
        readonly rename?: (
          conversationId: string,
          title: string,
        ) => Promise<void>;
        readonly setArchived?: (
          conversationId: string,
          archived: boolean,
        ) => Promise<unknown>;
        readonly setPinned: (
          conversationId: string,
          pinned: boolean,
        ) => Promise<{
          readonly id: string;
          readonly messages: readonly {
            readonly content: string;
            readonly id?: string;
            readonly messageId?: string;
            readonly parentMessageId?: string;
            readonly role: "assistant" | "user";
            readonly runId?: string;
          }[];
          readonly pinned: boolean;
          readonly runs: readonly FounderConversationRunView[];
          readonly title: string;
          readonly updatedAt: string;
        }>;
        readonly retry: (
          runId: string,
          onEvent: (event: unknown) => void,
        ) => Promise<ChatStreamControlV1>;
        readonly start: (
          input: {
            readonly author?: PersistedRunAuthorV1;
            readonly chatMode?:
              "ask" | "auto" | "build" | "orchestrate" | "plan";
            readonly codeWorkspaceId?: string | null;
            readonly conversationId?: string;
            readonly excludeMemory?: boolean;
            readonly turnsBack?: number;
            readonly excludedFileIds?: readonly string[];
            readonly incognitoLocalOnly?: boolean;
            readonly intent?: "auto" | "chat" | "research" | "work";
            readonly modelId?: string;
            readonly pace?: "quick" | "thorough";
            readonly privacyMode?: "incognito" | "standard" | "vault";
            readonly prompt: string;
            readonly researchProviderId?:
              | "auto"
              | "brave"
              | "duckduckgo"
              | "firecrawl"
              | "openrouter"
              | "perplexity"
              | "tavily";
            readonly routeId?:
              | "alibaba"
              | "allmodels"
              | "anthropic"
              | "antigravity-cli"
              | "auto"
              | "claude-cli"
              | "codex-cli"
              | "deepseek"
              | "gemini-cli"
              | "generic"
              | "google"
              | "minimax"
              | "mistral"
              | "nvidia"
              | "ollama"
              | "openai"
              | "openrouter"
              | "teyrin";
            readonly runUntilComplete?: boolean;
            readonly sensitivity?: "confidential" | "restricted";
          },
          onEvent: (event: unknown) => void,
        ) => Promise<ChatStreamControlV1>;
        readonly steer?: (runId: string, note: string) => Promise<boolean>;
        readonly takeUnusedSteering?: (
          runId: string,
        ) => Promise<readonly string[]>;
      };
      readonly routes: {
        readonly get: () => Promise<RouteTableStateView>;
        readonly set: (
          table: Readonly<
            Record<
              string,
              { readonly model: string; readonly providerId: string }
            >
          >,
        ) => Promise<RouteTableStateView>;
      };
      readonly usage: {
        readonly getMonthlyAlert?: () => Promise<MonthlySpendAlertView>;
        readonly getRollingCaps?: () => Promise<RollingSpendCapsView>;
        readonly setMonthlyAlert?: (
          thresholdUsdCents: number | null,
        ) => Promise<MonthlySpendAlertView>;
        readonly setRollingCaps?: (caps: {
          readonly dailyUsdCents: number | null;
          readonly weeklyUsdCents: number | null;
          readonly monthlyUsdCents: number | null;
        }) => Promise<RollingSpendCapsView>;
        readonly summary: () => Promise<UsageSummaryView>;
      };
      readonly code?: {
        readonly branches?: (workspaceId: string) => Promise<CodeBranchesView>;
        readonly checkout?: (
          workspaceId: string,
          branch: string,
          create?: boolean,
        ) => Promise<string>;
        readonly clone: (url: string) => Promise<CodeWorkspaceView>;
        readonly commit?: (
          workspaceId: string,
          message: string,
          branch?: string,
        ) => Promise<string>;
        readonly diagnostics?: (
          workspaceId: string,
          paths?: readonly string[],
        ) => Promise<CodeDiagnosticsResultView>;
        readonly diff: (workspaceId: string) => Promise<string>;
        readonly exportApply?: (
          workspaceId: string,
        ) => Promise<CodeExportResultView>;
        readonly exportPreview?: (
          workspaceId: string,
        ) => Promise<CodeExportPreviewView>;
        readonly fetch?: (workspaceId: string) => Promise<{
          readonly refs: readonly {
            readonly commit: string;
            readonly ref: string;
          }[];
          readonly remote: string;
        }>;
        readonly gitAuthor?: () => Promise<CodeGitAuthorView>;
        readonly log?: (
          workspaceId: string,
          limit?: number,
        ) => Promise<readonly CodeCommitLogEntryView[]>;
        readonly onChanged: (
          listener: (event: { readonly workspaceId: string }) => void,
        ) => () => void;
        readonly onProgress?: (
          listener: (event: CodeProgressEventView) => void,
        ) => () => void;
        readonly onTerminalOutput?: (
          listener: (event: CodeTerminalEventView) => void,
        ) => () => void;
        readonly openFolder: (
          projectId?: string | null,
          linkId?: string,
        ) => Promise<CodeWorkspaceView | undefined>;
        readonly setReadOnly?: (workspaceId: string) => Promise<CodeStateView>;
        readonly openWorktree?: () => Promise<CodeWorkspaceView | undefined>;
        readonly parsedDiff?: (
          workspaceId: string,
        ) => Promise<readonly ParsedDiffFileView[]>;
        readonly processStop?: (
          processId: string,
        ) => Promise<CodeBackgroundProcessView>;
        readonly processesList?: (
          workspaceId: string,
        ) => Promise<readonly CodeBackgroundProcessView[]>;
        readonly provisionToolchains?: () => Promise<CodeToolchainProvisionResultView>;
        readonly pull?: (workspaceId: string) => Promise<string>;
        readonly push?: (
          workspaceId: string,
          branch: string,
        ) => Promise<string>;
        readonly remoteStatus?: (
          workspaceId: string,
          refresh?: boolean,
        ) => Promise<CodeRemoteStatusView>;
        readonly remove: (workspaceId: string) => Promise<CodeStateView>;
        readonly setExecution?: (
          workspaceId: string,
          target: "sandbox" | "host",
        ) => Promise<CodeStateView>;
        readonly seePage?: (workspaceId: string, page: string) => Promise<void>;
        readonly revertFile?: (
          workspaceId: string,
          filePath: string,
        ) => Promise<string>;
        readonly revertHunk?: (
          workspaceId: string,
          filePath: string,
          hunkIndex: number,
        ) => Promise<string>;
        readonly select: (workspaceId: string | null) => Promise<CodeStateView>;
        readonly setGitAuthor?: (
          name: string,
          email: string,
        ) => Promise<CodeGitAuthorView>;
        readonly state: (projectId?: string | null) => Promise<CodeStateView>;
        readonly terminalBuffer?: (workspaceId: string) => Promise<{
          readonly buffer: string;
          readonly running: boolean;
        }>;
        readonly terminalClear?: (workspaceId: string) => Promise<void>;
        readonly terminalStart?: (workspaceId: string) => Promise<{
          readonly reused: boolean;
          readonly running: boolean;
          readonly workspaceId: string;
        }>;
        readonly terminalStop?: (workspaceId: string) => Promise<boolean>;
        readonly terminalWrite?: (
          workspaceId: string,
          data: string,
        ) => Promise<void>;
        readonly toolchains?: (
          workspaceId?: string,
        ) => Promise<CodeToolchainReportView>;
        readonly undo: (
          workspaceId: string,
          commit: string,
        ) => Promise<CodeWorkspaceView>;
      };
      readonly connections: {
        readonly list: () => Promise<readonly ConnectionSummaryView[]>;
      };
      readonly mcp: {
        readonly add: (server: McpServerInput) => Promise<McpServerView>;
        /** Opens Teyrin's secure key window for the token; main adds the server. */
        readonly addWithToken?: (input: {
          readonly headerName?: string;
          readonly name: string;
          readonly url: string;
        }) => Promise<McpServerView>;
        /** Opens Teyrin's secure key window once per variable; main adds the server. */
        readonly addLocalWithSecrets?: (input: {
          readonly args?: readonly string[];
          readonly command: string;
          readonly cwd?: string;
          readonly envNames: readonly string[];
          readonly name: string;
        }) => Promise<McpServerView>;
        readonly browseRegistry?: (
          input?:
            | string
            | { readonly forceRefresh?: boolean; readonly query?: string },
        ) => Promise<McpRegistryBrowseResultView>;
        readonly connectOAuth?: (input: {
          readonly clientId?: string;
          readonly name: string;
          readonly url: string;
        }) => Promise<{
          readonly connected: boolean;
          readonly serverId: string;
        }>;
        readonly list: () => Promise<readonly McpServerView[]>;
        readonly listToolDetails?: (
          serverId: string,
        ) => Promise<readonly McpServerToolDetailView[]>;
        readonly remove: (id: string) => Promise<readonly McpServerView[]>;
        readonly setAllowReadOnly?: (
          id: string,
          allow: boolean,
        ) => Promise<readonly McpServerView[]>;
        readonly setEnabled: (
          id: string,
          enabled: boolean,
        ) => Promise<readonly McpServerView[]>;
        readonly test: (id: string) => Promise<readonly McpServerView[]>;
      };
      readonly toolApprovals: {
        readonly alwaysAllowed: () => Promise<readonly string[]>;
        readonly askAgain: (toolName: string) => Promise<readonly string[]>;
        readonly dismissMigrationNotice?: () => Promise<null>;
        readonly migrationNotice?: () => Promise<{
          readonly dismissed: boolean;
          readonly migratedAt: string;
          readonly removedTools: readonly string[];
          readonly version: 1;
        } | null>;
        readonly resetAll?: () => Promise<readonly string[]>;
        readonly setPreset?: (
          presetId: AutonomyPresetIdView,
          enabled: boolean,
        ) => Promise<readonly string[]>;
        readonly subscriptionGuardrail?: {
          readonly get: () => Promise<{
            /** Why no automation can run, if none can. */
            readonly automationsBlockedBy?: "claude_only" | "plan_not_allowed";
            readonly blockUnattended: boolean;
          }>;
          readonly set: (
            blockUnattended: boolean,
          ) => Promise<{ readonly blockUnattended: boolean }>;
        };
        readonly bypassPermissions?: {
          readonly get: () => Promise<{ readonly enabled: boolean }>;
          readonly set: (
            enabled: boolean,
          ) => Promise<{ readonly enabled: boolean }>;
          readonly onChanged?: (
            listener: (state: { readonly enabled: boolean }) => void,
          ) => () => void;
        };
      };
      readonly buildRelease?: {
        readonly approveRelease: (input: {
          readonly digest: string;
          readonly runId: string;
        }) => Promise<ReleaseRunView>;
        readonly cancelBuild: (buildId: string) => Promise<boolean>;
        readonly cancelRelease: (runId: string) => Promise<ReleaseRunView>;
        readonly createProfile: (input: {
          readonly applicationPath?: string;
          readonly projectId: string;
          readonly projectName?: string;
          readonly workspaceId: string;
        }) => Promise<ReleaseProfileView>;
        readonly createRelease: (input: {
          readonly artifactId: string;
          readonly destinationId: string;
          readonly profileId: string;
          readonly track?: string;
          readonly version?: string;
        }) => Promise<ReleaseRunView>;
        readonly credentialStatus: () => Promise<ReleaseCredentialStatusView>;
        readonly listScreenshots: (profileId: string) => Promise<
          readonly {
            readonly fileName: string;
            readonly height: number;
            readonly relativePath: string;
            readonly valid: boolean;
            readonly reason?: string;
            readonly width: number;
          }[]
        >;
        readonly getRegulatoryAnswers: (
          projectId: string,
        ) => Promise<RegulatoryAnswersView | undefined>;
        readonly saveRegulatoryAnswers: (
          input: Partial<RegulatoryAnswersView> & {
            readonly projectId: string;
          },
        ) => Promise<RegulatoryAnswersView>;
        readonly proposeMetadata: (
          artifactId: string,
          locale?: string,
        ) => Promise<unknown>;
        readonly releaseReadiness: (
          artifactId: string,
          screenshots?: readonly string[],
        ) => Promise<ReleaseReadinessView>;
        readonly discover: (workspaceId: string) => Promise<{
          readonly guidance: readonly {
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
            readonly targetPlatforms: readonly BuildPlatformView[];
            readonly warnings: readonly string[];
          };
          readonly workspaceId: string;
          readonly workspaceName: string;
        }>;
        readonly deleteArtifact: (artifactId: string) => Promise<boolean>;
        readonly downloadArtifact: (artifactId: string) => Promise<{
          readonly path?: string;
          readonly status: "cancelled" | "saved";
        }>;
        readonly listArtifacts: () => Promise<
          readonly StoredBuildArtifactView[]
        >;
        readonly startOperation: (
          input: unknown,
        ) => Promise<BuildOperationView>;
        readonly listOperations: (
          projectId?: string,
        ) => Promise<readonly BuildOperationView[]>;
        readonly getOperation: (
          operationId: string,
        ) => Promise<BuildOperationView | undefined>;
        readonly cancelOperation: (
          operationId: string,
        ) => Promise<BuildOperationView>;
        readonly onOperation: (
          listener: (event: BuildOperationView) => void,
        ) => () => void;
        readonly onProgress: (
          listener: (event: BuildProgressEventView) => void,
        ) => () => void;
        readonly plan: (input: {
          readonly profileId: string;
          readonly request: {
            readonly kind: BuildKindView;
            readonly platform: BuildPlatformView;
            readonly version?: string;
          };
          readonly workspaceId: string;
        }) => Promise<{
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
        }>;
        readonly pollRelease: (runId: string) => Promise<ReleaseRunView>;
        readonly prepareRelease: (
          runId: string,
          purpose?: "publish" | "upload",
          rolloutPercentage?: number,
        ) => Promise<ReleaseApprovalView>;
        readonly publishRelease: (input: {
          readonly digest: string;
          readonly runId: string;
          readonly userFraction?: number;
        }) => Promise<ReleaseRunView>;
        readonly removeCredential: (
          provider: "app_store_connect" | "google_play",
        ) => Promise<ReleaseCredentialStatusView>;
        readonly removeProfile: (profileId: string) => Promise<boolean>;
        readonly retryRelease: (runId: string) => Promise<ReleaseRunView>;
        readonly saveCredential: (
          input:
            | {
                readonly allowedProjectIds?: readonly string[];
                readonly clientEmail?: string;
                readonly provider: "google_play";
              }
            | {
                readonly allowedProjectIds?: readonly string[];
                readonly issuerId: string;
                readonly keyId: string;
                readonly provider: "app_store_connect";
              },
        ) => Promise<
          ReleaseCredentialStatusView | { readonly cancelled: true }
        >;
        readonly saveProfile: (
          input: ReleaseProfileView,
        ) => Promise<ReleaseProfileView>;
        readonly snapshot: (
          projectId?: string,
        ) => Promise<BuildReleaseSnapshotView>;
        readonly startBuild: (input: {
          readonly buildNumber?: string;
          readonly destinationId?: string;
          readonly profileId: string;
          readonly request: {
            readonly kind: BuildKindView;
            readonly platform: BuildPlatformView;
            readonly version?: string;
          };
          readonly track?: string;
          readonly version?: string;
          readonly workspaceId: string;
        }) => Promise<{
          readonly artifacts: readonly StoredBuildArtifactView[];
          readonly buildId: string;
          readonly commitSha: string;
          readonly detail: string;
          readonly run?: ReleaseRunView;
          readonly status: "cancelled" | "failed" | "succeeded";
          readonly version: string;
        }>;
      };
      readonly deployTargets?: {
        readonly remove: (
          provider: DeployTargetProviderView,
        ) => Promise<DeployTargetStatusView>;
        readonly save: (
          input: DeployTargetSaveInputView,
        ) => Promise<DeployTargetStatusView>;
        readonly status: () => Promise<DeployTargetStatusView>;
      };
      readonly personalMail?: {
        readonly add: (input: {
          readonly email: string;
          readonly imapHost?: string;
          readonly imapPort?: number;
          readonly label: string;
          readonly password: string;
          readonly provider:
            "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";
          readonly smtpHost?: string;
          readonly smtpPort?: number;
          readonly username?: string;
        }) => Promise<{
          readonly createdAt: string;
          readonly email: string;
          readonly id: string;
          readonly imapHost: string;
          readonly imapPort: number;
          readonly label: string;
          readonly lastError?: string;
          readonly lastVerifiedAt?: string;
          readonly provider:
            "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";
          readonly smtpHost: string;
          readonly smtpPort: number;
          readonly status: "connected" | "error";
          readonly username: string;
        }>;
        readonly list: () => Promise<
          readonly {
            readonly createdAt: string;
            readonly email: string;
            readonly id: string;
            readonly imapHost: string;
            readonly imapPort: number;
            readonly label: string;
            readonly lastError?: string;
            readonly lastVerifiedAt?: string;
            readonly provider:
              "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";
            readonly smtpHost: string;
            readonly smtpPort: number;
            readonly status: "connected" | "error";
            readonly username: string;
          }[]
        >;
        readonly remove: (accountId: string) => Promise<
          readonly {
            readonly createdAt: string;
            readonly email: string;
            readonly id: string;
            readonly imapHost: string;
            readonly imapPort: number;
            readonly label: string;
            readonly lastError?: string;
            readonly lastVerifiedAt?: string;
            readonly provider:
              "fastmail" | "gmail" | "icloud" | "imap" | "outlook_personal";
            readonly smtpHost: string;
            readonly smtpPort: number;
            readonly status: "connected" | "error";
            readonly username: string;
          }[]
        >;
        readonly test?: (accountId: string) => Promise<{
          readonly error?: string;
          readonly messageCount?: number;
          readonly ok: boolean;
        }>;
      };
      readonly chatLimits: {
        readonly get: () => Promise<ChatLimitsView>;
        readonly set: (limits: ChatLimitsInput) => Promise<ChatLimitsView>;
      };
      readonly webResearch: {
        readonly get: () => Promise<{
          readonly configuredProfiles: readonly (
            | "brave"
            | "duckduckgo"
            | "firecrawl"
            | "openrouter"
            | "perplexity"
            | "tavily"
          )[];
          readonly preference: "ask" | "automatic" | "off";
        }>;
        readonly set: (preference: "ask" | "automatic" | "off") => Promise<{
          readonly configuredProfiles: readonly (
            | "brave"
            | "duckduckgo"
            | "firecrawl"
            | "openrouter"
            | "perplexity"
            | "tavily"
          )[];
          readonly preference: "ask" | "automatic" | "off";
        }>;
      };
      readonly memory: {
        readonly commitExternalImport?: (input: {
          readonly items: readonly {
            readonly category:
              | "decision"
              | "fact"
              | "open_item"
              | "preference"
              | "procedure"
              | "relationship";
            readonly classification:
              "confidential" | "internal" | "public" | "restricted";
            readonly id: string;
            readonly pinned?: boolean;
            readonly scope: "user_private" | "workspace_private";
            readonly sourceHint?: string;
            readonly text: string;
          }[];
          readonly projectId?: string;
        }) => Promise<{
          readonly imported: number;
          readonly skipped: number;
          readonly updated: number;
        }>;
        readonly confirm: (recordId: string) => Promise<FounderMemoryStateView>;
        readonly dismiss: (recordId: string) => Promise<FounderMemoryStateView>;
        readonly edit: (
          inputOrRecordId:
            | string
            | {
                readonly localOnly?: boolean;
                readonly pinned?: boolean;
                readonly recordId: string;
                readonly scope?: "user_private" | "workspace_private";
                readonly text: string;
              },
          text?: string,
        ) => Promise<FounderMemoryStateView>;
        readonly exportMarkdown: () => Promise<{
          readonly count: number;
          readonly markdown: string;
        }>;
        readonly exportPortableBundle?: () => Promise<{
          readonly exportedAt: string;
          readonly followUps: readonly FollowUpEntryGlobalView[];
          readonly memories: {
            readonly count: number;
            readonly markdown: string;
          };
          readonly playbooks: readonly {
            readonly body: string;
            readonly category: string;
            readonly description: string;
            readonly mode?: "ask" | "build" | "plan";
            readonly name: string;
            readonly slashCommand: string;
            readonly source: string;
            readonly title: string;
          }[];
          readonly schemaVersion: "teyrin.portable-bundle.v1";
          readonly standingOrders: readonly StandingOrderGlobalView[];
        }>;
        readonly forget: (recordId: string) => Promise<FounderMemoryStateView>;
        readonly getGlobalInstructions?: () => Promise<string>;
        readonly getState: () => Promise<FounderMemoryStateView>;
        readonly importMarkdown: (
          input: string | { readonly markdown: string },
        ) => Promise<{
          readonly imported: number;
          readonly skipped: number;
          readonly updated: number;
        }>;
        readonly listPending?: () => Promise<
          readonly PendingSensitiveMemoryViewV1[]
        >;
        readonly onMemoryNotice?: (
          listener: (notice: MemoryNoticeEventView) => void,
        ) => () => void;
        readonly onNotice?: (
          listener: (notice: MemoryNoticeEventView) => void,
        ) => () => void;
        readonly previewExternalImport?: (input: {
          readonly defaultScope?: "user_private" | "workspace_private";
          readonly rawText: string;
          readonly source?:
            | "auto"
            | "chatgpt"
            | "claude"
            | "gemini"
            | "json"
            | "markdown"
            | "perplexity";
        }) => Promise<{
          readonly detectedSource:
            | "chatgpt"
            | "claude"
            | "gemini"
            | "json"
            | "markdown"
            | "perplexity";
          readonly items: readonly {
            readonly category:
              | "decision"
              | "fact"
              | "open_item"
              | "preference"
              | "procedure"
              | "relationship";
            readonly classification:
              "confidential" | "internal" | "public" | "restricted";
            readonly id: string;
            readonly pinned?: boolean;
            readonly scope: "user_private" | "workspace_private";
            readonly sourceHint?: string;
            readonly text: string;
          }[];
          readonly skippedDuplicates: number;
          readonly skippedSuspicious: number;
          readonly totalRawLines: number;
        }>;
        readonly remember: (
          input:
            | string
            | {
                readonly category?:
                  | "decision"
                  | "fact"
                  | "open_item"
                  | "preference"
                  | "procedure"
                  | "relationship";
                readonly localOnly?: boolean;
                readonly pinned?: boolean;
                readonly projectId?: string;
                readonly scope?: "user_private" | "workspace_private";
                readonly text: string;
              },
        ) => Promise<FounderMemoryStateView>;
        readonly resolveConflict: (
          input:
            | {
                readonly keepRecordId: string;
                readonly supersedeRecordIds: readonly string[];
              }
            | {
                readonly keepAllRecordIds: readonly string[];
              },
        ) => Promise<FounderMemoryStateView>;
        readonly respondCrossProjectPrompt?: (input: {
          readonly enable: boolean;
        }) => Promise<FounderMemoryStateView>;
        readonly respondPending?: (input: {
          readonly decision: "accept" | "dismiss";
          readonly pendingId: string;
        }) => Promise<MemoryRespondPendingResultView>;
        readonly setGlobalInstructions?: (
          instructions: string,
        ) => Promise<string>;
        readonly setAutomaticPreference: (
          preference: "off" | "on",
        ) => Promise<FounderMemoryStateView>;
        readonly setCrossProjectRecall: (
          enabled: boolean,
        ) => Promise<FounderMemoryStateView>;
        readonly setLocalOnly?: (
          memoryIdOrInput:
            | string
            | {
                readonly localOnly: boolean;
                readonly memoryId?: string;
                readonly recordId?: string;
              },
          localOnly?: boolean,
        ) => Promise<FounderMemoryStateView>;
        readonly setPinned: (input: {
          readonly pinned: boolean;
          readonly recordId: string;
        }) => Promise<FounderMemoryStateView>;
        readonly undo?: (input: {
          readonly conversationId?: string;
          readonly messageHash?: string;
          readonly recordId: string;
        }) => Promise<MemoryUndoResultView>;
        readonly whyUsed: (recordId: string) => Promise<string>;
      };
      readonly project: {
        readonly archive: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          projectId: string;
        }) => Promise<unknown>;
        readonly create: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          name: string;
          parentProjectId?: string;
        }) => Promise<unknown>;
        readonly createFromFolder?: (input: {
          expectedRevision: number;
          idempotencyKey: string;
        }) => Promise<unknown>;
        readonly getCatalogue: () => Promise<ProjectCatalogueView>;
        readonly onChanged: (listener: (event: unknown) => void) => () => void;
        /** Without a parent, the project stands on its own. */
        readonly move?: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          parentProjectId?: string;
          projectId: string;
        }) => Promise<unknown>;
        readonly rename: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          name: string;
          projectId: string;
        }) => Promise<unknown>;
        readonly restore: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          projectId: string;
        }) => Promise<unknown>;
        readonly select: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          projectId: string;
        }) => Promise<unknown>;
        readonly selectRoot: (input: {
          expectedRevision: number;
          idempotencyKey: string;
        }) => Promise<unknown>;
      };
      readonly workspace: {
        readonly archive: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          workspaceId: string;
        }) => Promise<unknown>;
        readonly create: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          name: string;
        }) => Promise<unknown>;
        readonly getCatalogue: () => Promise<WorkspaceCatalogueView>;
        readonly onChanged: (listener: (event: unknown) => void) => () => void;
        readonly rename: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          name: string;
          workspaceId: string;
        }) => Promise<unknown>;
        readonly restore: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          workspaceId: string;
        }) => Promise<unknown>;
        readonly select: (input: {
          expectedRevision: number;
          idempotencyKey: string;
          workspaceId: string;
        }) => Promise<unknown>;
      };
      readonly microsoft: {
        readonly clearOAuthConfig?: () => Promise<MicrosoftOAuthConfigStatusView>;
        readonly configure: (input: {
          clientId: string;
          tenantId: string;
        }) => Promise<MicrosoftDesktopState>;
        readonly connect: () => Promise<{
          expiresAt: string;
          status: "browser_opened";
        }>;
        readonly disconnect: (
          connectionId: string,
        ) => Promise<MicrosoftDesktopState>;
        readonly discoverSharePointDrives: (input: {
          connectionId: string;
          siteProviderObjectId: string;
        }) => Promise<MicrosoftEvidenceView>;
        readonly enableSharePoint: (connectionId: string) => Promise<{
          expiresAt: string;
          status: "browser_opened";
        }>;
        readonly getEvidence: (
          connectionId: string,
        ) => Promise<MicrosoftEvidenceView>;
        readonly getState: () => Promise<MicrosoftDesktopState>;
        readonly oauthStatus?: () => Promise<MicrosoftOAuthConfigStatusView>;
        readonly openEvidenceSource: (input: {
          connectionId: string;
          sourceId: string;
        }) => Promise<{ status: "opened" }>;
        readonly refreshEvidenceRoots: (
          connectionId: string,
        ) => Promise<MicrosoftEvidenceView>;
        readonly saveOAuthConfig?: (input: {
          readonly clientId: string;
          readonly tenantId: string;
        }) => Promise<MicrosoftOAuthConfigStatusView>;
        readonly searchEvidence: (input: {
          connectionId: string;
          limit: number;
          query: string;
        }) => Promise<readonly MicrosoftEvidenceResultView[]>;
        readonly searchSharePointSites: (input: {
          connectionId: string;
          query: string;
        }) => Promise<readonly MicrosoftSharePointSiteView[]>;
        readonly selectEvidenceRoot: (input: {
          connectionId: string;
          providerObjectId: string;
          selected: boolean;
        }) => Promise<MicrosoftEvidenceView>;
        readonly syncEvidence: (
          connectionId: string,
        ) => Promise<MicrosoftSyncSummaryView>;
      };
      readonly provider: {
        readonly configureGeneric: (input: {
          endpoint: string;
          model: string;
        }) => Promise<FounderProviderStateView>;
        readonly configure: (input: {
          readonly providerId: string;
        }) => Promise<FounderProviderStateView>;
        readonly configureDeepSeek: () => Promise<FounderProviderStateView>;
        readonly configureOpenRouter: () => Promise<FounderProviderStateView>;
        readonly configureResearchBrave: () => Promise<{
          readonly configured: boolean;
        }>;
        readonly configureResearchPerplexity: () => Promise<{
          readonly configured: boolean;
        }>;
        readonly configureResearchTavily: () => Promise<{
          readonly configured: boolean;
        }>;
        readonly configureResearchFirecrawl: () => Promise<{
          readonly configured: boolean;
        }>;
        readonly getState: () => Promise<FounderProviderStateView>;
        readonly setDisabled?: (input: {
          readonly disabled: boolean;
          readonly providerId: string;
        }) => Promise<FounderProviderStateView>;
      };
      readonly skills?: {
        readonly approveProposal?: (input: {
          readonly editedContent?: string;
          readonly id: string;
        }) => Promise<{
          readonly proposal: SkillProposalGlobalView;
          readonly skill: SkillStudioRecordView;
        }>;
        readonly delete: (
          slug: string,
        ) => Promise<{ readonly deleted: boolean; readonly slug: string }>;
        readonly dismissProposal?: (
          id: string,
        ) => Promise<SkillProposalGlobalView>;
        readonly list: () => Promise<readonly SkillStudioRecordView[]>;
        readonly listProposals?: (
          status?: "approved" | "dismissed" | "pending",
        ) => Promise<readonly SkillProposalGlobalView[]>;
        readonly renderPrompt: (
          slug: string,
          inputValues?: Readonly<Record<string, string>>,
        ) => Promise<{
          readonly canModifyPermissions: false;
          readonly mode?: "ask" | "build" | "plan";
          readonly prompt: string;
          readonly skill: SkillStudioRecordView;
          readonly trust:
            "built_in" | "owner_configured" | "untrusted_repo_data";
        }>;
        readonly resetBuiltIn: (slug: string) => Promise<SkillStudioRecordView>;
        readonly save: (input: {
          readonly body: string;
          readonly category: string;
          readonly description: string;
          readonly inputs?: readonly SkillStudioInputFieldView[];
          readonly mode?: "ask" | "build" | "plan";
          readonly name: string;
          readonly slashCommand?: string;
          readonly title: string;
        }) => Promise<SkillStudioRecordView>;
        readonly telemetry?: () => Promise<readonly SkillTelemetryGlobalView[]>;
      };
      readonly followups?: {
        readonly insights: () => Promise<
          readonly {
            readonly contactName: string;
            readonly organisation?: string;
            readonly phrase: string;
            readonly topic: string;
          }[]
        >;
        readonly list: (input?: {
          readonly dueOnly?: boolean;
          readonly projectId?: string;
          readonly status?: "closed" | "open" | "replied" | "snoozed";
        }) => Promise<readonly FollowUpEntryGlobalView[]>;
        readonly log: (input: {
          readonly capturedPhrases?: readonly string[];
          readonly channel?:
            "email" | "in_person" | "linkedin" | "message" | "other" | "phone";
          readonly contactName: string;
          readonly followUpInDays?: number;
          readonly maxFollowUps?: number;
          readonly notes?: string;
          readonly organisation?: string;
          readonly projectId?: string;
          readonly topic: string;
        }) => Promise<FollowUpEntryGlobalView>;
        readonly update: (input: {
          readonly addCapturedPhrases?: readonly string[];
          readonly id: string;
          readonly incrementFollowUpCount?: boolean;
          readonly notes?: string;
          readonly snoozeDays?: number;
          readonly status?: "closed" | "open" | "replied" | "snoozed";
        }) => Promise<FollowUpEntryGlobalView>;
      };
      readonly verify?: {
        readonly review: (input: {
          readonly authorModel?: string;
          readonly authorProvider?: string;
          readonly classification?:
            "confidential" | "internal" | "public" | "restricted";
          readonly deliverableText: string;
          readonly deliverableTitle?: string;
          readonly evidenceSummary?: string;
          readonly requireEvidence?: boolean;
          readonly requirement: string;
        }) => Promise<{
          readonly checkedAt: string;
          readonly criticFindings: readonly {
            readonly category: string;
            readonly evidence?: string;
            readonly severity: "blocker" | "info" | "warning";
            readonly summary: string;
          }[];
          readonly deterministicFindings: readonly {
            readonly category: string;
            readonly evidence?: string;
            readonly severity: "blocker" | "info" | "warning";
            readonly summary: string;
          }[];
          readonly independentModelFamily: boolean;
          readonly proofSummary: string;
          readonly reviewerModel?: string;
          readonly reviewerProvider?: string;
          readonly status: "blocked" | "needs_attention" | "passed";
        }>;
      };
      readonly privateVault?: {
        readonly changePin: (
          currentPin: string,
          newPin: string,
        ) => Promise<PrivateVaultStatusGlobalView>;
        readonly deleteConversation: (
          conversationId: string,
        ) => Promise<boolean>;
        readonly getConversation: (
          conversationId: string,
        ) => Promise<PrivateVaultConversationGlobalView | null>;
        readonly getStatus: () => Promise<PrivateVaultStatusGlobalView>;
        readonly listConversations: () => Promise<
          readonly PrivateVaultConversationSummaryGlobalView[]
        >;
        readonly lock: () => Promise<PrivateVaultStatusGlobalView>;
        readonly onLockChanged: (
          listener: (status: PrivateVaultStatusGlobalView) => void,
        ) => () => void;
        readonly renameConversation: (
          conversationId: string,
          title: string,
        ) => Promise<unknown>;
        readonly resetVault: (
          confirmText: string,
        ) => Promise<PrivateVaultStatusGlobalView>;
        readonly setAutoLockMinutes: (
          minutes: number,
        ) => Promise<PrivateVaultStatusGlobalView>;
        readonly setupPin: (
          pin: string,
          autoLockMinutes?: number,
        ) => Promise<PrivateVaultStatusGlobalView>;
        readonly unlock: (pin: string) => Promise<PrivateVaultStatusGlobalView>;
      };
      readonly voice?: {
        readonly getStatus: () => Promise<VoiceStatusGlobalView>;
        readonly synthesizeSpeech: (request: {
          readonly localOnly?: boolean;
          readonly preferredEngine?: "openai" | "system";
          readonly sensitivity?:
            "confidential" | "internal" | "public" | "restricted";
          readonly speechRate?: number;
          readonly text: string;
          readonly voice?: string;
        }) => Promise<VoiceSynthesizeGlobalView>;
        readonly transcribeAudio: (request: {
          readonly audioBase64: string;
          readonly localOnly?: boolean;
          readonly mimeType?: string;
          readonly preferredEngine?:
            | "auto"
            | "gemini"
            | "local-linux"
            | "local-macos"
            | "local-windows"
            | "openai";
          readonly sensitivity?:
            "confidential" | "internal" | "public" | "restricted";
        }) => Promise<{
          readonly durationMs: number;
          readonly engine: string;
          readonly fallbackReason?: string;
          readonly localOnlyEnforced: boolean;
          readonly text: string;
        }>;
        readonly updateConfig: (patch: {
          readonly autoSpeakReplies?: boolean;
          readonly handsFreeContinuous?: boolean;
          readonly silenceTimeoutMs?: number;
          readonly speechRate?: number;
          readonly sttEngine?:
            | "auto"
            | "gemini"
            | "local-linux"
            | "local-macos"
            | "local-windows"
            | "openai";
          readonly ttsEngine?: "openai" | "system";
          readonly ttsVoice?: string;
        }) => Promise<VoiceConfigGlobalView>;
      };
      readonly quickCapture?: {
        readonly getStatus: () => Promise<QuickCaptureStatusView>;
        readonly hide: () => Promise<void>;
        readonly onCaptured: (
          listener: (payload: {
            readonly mode: "ask" | "memory";
            readonly text: string;
          }) => void,
        ) => () => void;
        readonly resize: (height: number) => Promise<void>;
        readonly status?: () => Promise<
          QuickCaptureStatusView & { readonly hotkey: string }
        >;
        readonly submit: (payload: {
          readonly mode: "ask" | "memory";
          readonly text: string;
        }) => Promise<{ readonly submitted: boolean }>;
        readonly updateConfig: (patch: {
          readonly enabled?: boolean;
          readonly shortcut?: string;
        }) => Promise<QuickCaptureStatusView>;
      };
      readonly proactive?: {
        readonly addStandingOrder?: (input: {
          readonly category?:
            | "custom"
            | "follow_ups"
            | "marketing"
            | "operations"
            | "revenue"
            | "web_watch";
          readonly instruction: string;
          readonly title: string;
        }) => Promise<StandingOrderGlobalView>;
        readonly addWatchedUrl: (input: {
          readonly label: string;
          readonly url: string;
        }) => Promise<WatchedUrlMonitorGlobalView>;
        readonly approveItem: (
          id: string,
        ) => Promise<ProactiveApproveResultGlobalView>;
        readonly dismissItem: (
          id: string,
        ) => Promise<ProactiveInboxItemGlobalView>;
        readonly getState: () => Promise<ProactiveStateGlobalView>;
        readonly onChanged: (
          listener: (state: ProactiveStateGlobalView) => void,
        ) => () => void;
        readonly removeStandingOrder?: (id: string) => Promise<boolean>;
        readonly removeWatchedUrl: (id: string) => Promise<boolean>;
        readonly runNow: (options?: {
          readonly force?: boolean;
          readonly ignoreQuietHours?: boolean;
        }) => Promise<ProactiveHeartbeatRunGlobalView>;
        readonly setPaused: (
          paused: boolean,
        ) => Promise<ProactiveHeartbeatConfigGlobalView>;
        readonly snoozeItem: (
          id: string,
          minutes: number,
        ) => Promise<ProactiveInboxItemGlobalView>;
        readonly updateStandingOrder?: (input: {
          readonly category?:
            | "custom"
            | "follow_ups"
            | "marketing"
            | "operations"
            | "revenue"
            | "web_watch";
          readonly enabled?: boolean;
          readonly id: string;
          readonly instruction?: string;
          readonly title?: string;
        }) => Promise<StandingOrderGlobalView>;
        readonly updateConfig: (patch: {
          readonly enabled?: boolean;
          readonly intervalMinutes?: number;
          readonly monitors?: {
            readonly calendar?: boolean;
            readonly commitments?: boolean;
            readonly email?: boolean;
            readonly followUps?: boolean;
            readonly github?: boolean;
          };
          readonly paused?: boolean;
          readonly quietHoursEnabled?: boolean;
          readonly quietHoursEnd?: string;
          readonly quietHoursStart?: string;
        }) => Promise<ProactiveHeartbeatConfigGlobalView>;
      };
      readonly orchestrate?: {
        readonly getGoalDiff?: (
          goalRunId: string,
        ) => Promise<MissionControlDiffView>;
        readonly getMissionControlSnapshot?: () => Promise<MissionControlSnapshotView>;
        readonly review?: (input: {
          readonly workPackageId: string;
          readonly goalRunId?: string;
        }) => Promise<{ readonly text: string; readonly truncated: boolean }>;
        readonly getRoutes?: () => Promise<OrchestrationRoutesStateView>;
        readonly listGoalRuns?: () => Promise<readonly unknown[]>;
        readonly onGoalChanged?: (
          listener: (event: unknown) => void,
        ) => () => void;
        readonly mergeVerifiedGoal?: (goalRunId: string) => Promise<unknown>;
        readonly listReconciliations: () => Promise<readonly unknown[]>;
        readonly pauseGoalRun?: (goalRunId: string) => Promise<unknown>;
        readonly pauseParallelStep?: (input: {
          readonly goalRunId: string;
          readonly stepId: string;
          readonly reason?: string;
        }) => Promise<unknown>;
        readonly resumeParallelStep?: (input: {
          readonly goalRunId: string;
          readonly stepId: string;
        }) => Promise<unknown>;
        readonly cancelParallelStep?: (input: {
          readonly goalRunId: string;
          readonly stepId: string;
          readonly reason?: string;
        }) => Promise<unknown>;
        readonly retryParallelStep?: (input: {
          readonly goalRunId: string;
          readonly stepId: string;
        }) => Promise<unknown>;
        readonly resolveReconciliation: (input: {
          readonly actualSpendUsd?: number;
          readonly intentId: string;
          readonly note?: string;
          readonly resolution: "committed" | "failed";
        }) => Promise<unknown>;
        readonly resumeGoalRun?: (goalRunId: string) => Promise<unknown>;
        readonly prepareGoalDependencies?: (
          goalRunId: string,
        ) => Promise<unknown>;
        readonly setRoutes?: (routes: {
          readonly architect?: OrchestrationRouteChoiceView | null;
          readonly background?: OrchestrationRouteChoiceView | null;
          readonly cloudEscalation?: OrchestrationRouteChoiceView | null;
          readonly localWorker?: OrchestrationRouteChoiceView | null;
          readonly reviewer?: OrchestrationRouteChoiceView | null;
          readonly research?: OrchestrationRouteChoiceView | null;
          readonly repair?: OrchestrationRouteChoiceView | null;
          readonly specialist?: OrchestrationRouteChoiceView | null;
        }) => Promise<OrchestrationRoutesStateView>;
        readonly setConcurrency?: (
          value: "auto" | number,
        ) => Promise<OrchestrationRoutesStateView>;
        readonly setUnknownPriceModels?: (
          enabled: boolean,
        ) => Promise<OrchestrationRoutesStateView>;
        readonly setUnknownPriceProviders?: (
          providerIds: readonly string[],
        ) => Promise<OrchestrationRoutesStateView>;
        readonly dismissGoalRun?: (goalRunId: string) => Promise<{
          readonly ok: true;
          readonly goalRunId: string;
          readonly removed: boolean;
        }>;
        readonly stopGoalRun?: (goalRunId: string) => Promise<unknown>;
        readonly steer?: (input: {
          readonly note: string;
          readonly workPackageId: string;
        }) => Promise<{
          readonly queueLength: number;
          readonly queued: boolean;
          readonly workPackageId: string;
        }>;
      };
      readonly collab?: CollabBridgeGlobalView;
      readonly memoryListPending?: () => Promise<
        readonly PendingSensitiveMemoryViewV1[]
      >;
      readonly memoryRespondCrossProjectPrompt?: (input: {
        readonly enable: boolean;
      }) => Promise<FounderMemoryStateView>;
      readonly memoryRespondPending?: (input: {
        readonly decision: "accept" | "dismiss";
        readonly pendingId: string;
      }) => Promise<MemoryRespondPendingResultView>;
      readonly memoryUndo?: (input: {
        readonly conversationId?: string;
        readonly messageHash?: string;
        readonly recordId: string;
        readonly restore?: boolean;
      }) => Promise<MemoryUndoResultView>;
      readonly onMemoryNotice?: (
        listener: (notice: MemoryNoticeEventView) => void,
      ) => () => void;
    };
  }

  type CollabRoleGlobalView = "editor" | "trusted_collaborator" | "viewer";

  interface CollabInviteGlobalView {
    readonly active: boolean;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly id: string;
    readonly memberCount: number;
    readonly role: CollabRoleGlobalView;
  }

  interface CollabMemberGlobalView {
    readonly connected: boolean;
    readonly displayName: string;
    readonly id: string;
    readonly inviteId: string;
    readonly joinedAt: string;
    readonly removed: boolean;
    readonly role: CollabRoleGlobalView;
  }

  interface CollabSharedItemsGlobalView {
    readonly excluded: readonly string[];
    readonly included: readonly string[];
    readonly newItems: boolean;
  }

  interface CollabItemGlobalView {
    readonly chatIds?: readonly string[];
    readonly id: string;
    readonly kind: "chat" | "file";
    readonly title: string;
    readonly updatedAt: string;
    readonly uploaded?: boolean;
  }

  interface CollabShareGlobalView {
    readonly invites: readonly CollabInviteGlobalView[];
    readonly link: "connecting" | "off" | "offline" | "online" | "unavailable";
    readonly members: readonly CollabMemberGlobalView[];
    readonly name: string;
    readonly paused: boolean;
    readonly projectId: string;
    readonly shared?: CollabSharedItemsGlobalView;
    readonly unreadMessages: number;
  }

  interface CollabMessageGlobalView {
    readonly at: string;
    readonly authorName: string;
    readonly fromOwner: boolean;
    readonly id: string;
    readonly text: string;
  }

  interface CollabBridgeGlobalView {
    readonly createInvite: (input: {
      readonly expiresInHours: number;
      readonly projectId: string;
      readonly role: "editor" | "viewer";
    }) => Promise<{ readonly link: string }>;
    readonly createOrUpdateShare: (input: {
      readonly projectId: string;
      readonly projectName: string;
      readonly shared: CollabSharedItemsGlobalView;
    }) => Promise<CollabShareGlobalView>;
    readonly endShare: (projectId: string) => Promise<void>;
    readonly getState: (projectId: string) => Promise<{
      readonly messages: readonly CollabMessageGlobalView[];
      readonly share: CollabShareGlobalView;
    } | null>;
    readonly listItems: (
      projectId: string,
    ) => Promise<readonly CollabItemGlobalView[]>;
    readonly listShares: () => Promise<readonly CollabShareGlobalView[]>;
    readonly markRead: (projectId: string) => Promise<void>;
    readonly onChanged: (
      listener: (change: {
        readonly projectId: string;
        readonly reason: string;
      }) => void,
    ) => () => void;
    readonly pauseLiveHost: (
      projectId: string,
      paused: boolean,
    ) => Promise<CollabShareGlobalView>;
    readonly postMessage: (projectId: string, text: string) => Promise<void>;
    readonly revokeInvite: (
      projectId: string,
      inviteId: string,
    ) => Promise<unknown>;
  }

  interface SkillStudioInputFieldView {
    readonly defaultValue?: string;
    readonly key: string;
    readonly label: string;
    readonly placeholder?: string;
    readonly required?: boolean;
  }

  interface SkillStudioRecordView {
    readonly body: string;
    readonly canModifyPermissions: false;
    readonly category: string;
    readonly customized?: boolean;
    readonly description: string;
    readonly enabled?: boolean;
    readonly inputs: readonly SkillStudioInputFieldView[];
    readonly mode?: "ask" | "build" | "plan";
    readonly name: string;
    readonly readOnly: boolean;
    readonly relativePath?: string;
    readonly slashCommand: string;
    readonly source: "built_in" | "custom" | "workspace";
    readonly title: string;
    readonly trust: "built_in" | "owner_configured" | "untrusted_repo_data";
    readonly version?: number;
  }

  interface PrivateVaultStatusGlobalView {
    readonly autoLockMinutes: number;
    readonly configured: boolean;
    readonly conversationCount: number;
    readonly failedAttempts: number;
    readonly lockedUntil: string | null;
    readonly remainingLockoutMs: number;
    readonly remainingLockoutSeconds: number;
    readonly unlocked: boolean;
  }

  interface PrivateVaultConversationSummaryGlobalView {
    readonly createdAt: string;
    readonly id: string;
    readonly messageCount: number;
    readonly preview: string;
    readonly title: string;
    readonly updatedAt: string;
  }

  interface PrivateVaultConversationGlobalView {
    readonly createdAt: string;
    readonly id: string;
    readonly messages: readonly {
      readonly content: string;
      readonly createdAt: string;
      readonly id: string;
      readonly role: "assistant" | "user";
    }[];
    readonly title: string;
    readonly updatedAt: string;
  }

  interface VoiceConfigGlobalView {
    readonly autoSpeakReplies: boolean;
    readonly handsFreeContinuous: boolean;
    readonly silenceTimeoutMs: number;
    readonly speechRate: number;
    readonly sttEngine:
      | "auto"
      | "gemini"
      | "local-linux"
      | "local-macos"
      | "local-windows"
      | "openai";
    readonly ttsEngine: "auto" | "openai" | "system";
    readonly ttsVoice: string;
  }

  interface VoiceStatusGlobalView {
    readonly config: VoiceConfigGlobalView;
    readonly geminiConfigured: boolean;
    readonly localMacOsAvailable?: boolean;
    readonly localWindowsAvailable: boolean;
    readonly naturalVoiceIncluded?: boolean;
    readonly openaiConfigured: boolean;
    readonly windowsVoices: readonly string[];
  }

  interface VoiceSynthesizeGlobalView {
    readonly audioBase64?: string;
    readonly engine: "openai" | "system" | "teyrin";
    readonly mimeType?: string;
    readonly preferredVoice?: string;
    readonly speechRate?: number;
    readonly spokenText: string;
  }

  interface QuickCaptureStatusView {
    readonly conflict: boolean;
    readonly enabled: boolean;
    readonly error?: string;
    readonly registered: boolean;
    readonly shortcut: string;
    readonly windowVisible: boolean;
  }

  interface WatchedUrlMonitorGlobalView {
    readonly id: string;
    readonly label: string;
    readonly lastChangedAt?: string;
    readonly lastCheckedAt?: string;
    readonly lastHash?: string;
    readonly url: string;
  }

  interface SkillProposalGlobalView {
    readonly category?: string;
    readonly createdAt: string;
    readonly description?: string;
    readonly diffPreview: string;
    readonly id: string;
    readonly kind: "create" | "patch";
    readonly mode?: "ask" | "build" | "plan";
    readonly proposedContent: string;
    readonly reason: string;
    readonly reviewedAt?: string;
    readonly sourceConversationId?: string;
    readonly status: "approved" | "dismissed" | "pending";
    readonly targetSkillName: string;
    readonly targetSkillTitle: string;
  }

  interface SkillTelemetryGlobalView {
    readonly editCount: number;
    readonly lastUsedAt: string;
    readonly runCount: number;
    readonly skillName: string;
  }

  interface FollowUpEntryGlobalView {
    readonly capturedPhrases: readonly string[];
    readonly channel:
      "email" | "in_person" | "linkedin" | "message" | "other" | "phone";
    readonly contactName: string;
    readonly createdAt: string;
    readonly followUpCount: number;
    readonly id: string;
    readonly lastTouchAt: string;
    readonly maxFollowUps: number;
    readonly nextDueAt: string;
    readonly notes?: string;
    readonly organisation?: string;
    readonly projectId?: string;
    readonly status: "closed" | "open" | "replied" | "snoozed";
    readonly topic: string;
    readonly updatedAt: string;
  }

  interface StandingOrderGlobalView {
    readonly category:
      | "custom"
      | "follow_ups"
      | "marketing"
      | "operations"
      | "revenue"
      | "web_watch";
    readonly createdAt: string;
    readonly enabled: boolean;
    readonly id: string;
    readonly instruction: string;
    readonly lastEvaluatedAt?: string;
    readonly quietWhenNothingNew: true;
    readonly title: string;
    readonly updatedAt: string;
  }

  interface ProactiveHeartbeatConfigGlobalView {
    readonly enabled: boolean;
    readonly intervalMinutes: number;
    readonly monitors: {
      readonly businessPulse?: boolean;
      readonly calendar: boolean;
      readonly commitments?: boolean;
      readonly email: boolean;
      readonly followUps?: boolean;
      readonly github: boolean;
      readonly learning?: boolean;
      readonly standingOrders?: readonly StandingOrderGlobalView[];
      readonly watchedUrls: readonly WatchedUrlMonitorGlobalView[];
    };
    readonly paused: boolean;
    readonly quietHoursEnabled: boolean;
    readonly quietHoursEnd: string;
    readonly quietHoursStart: string;
  }

  interface ProactiveDraftedActionGlobalView {
    readonly kind: "follow_up" | "open_chat" | "reply_email" | "review_pr";
    readonly label: string;
    readonly prompt: string;
    readonly requiresApproval: true;
  }

  interface ProactiveInboxItemGlobalView {
    readonly createdAt: string;
    readonly detail?: string;
    readonly draftedAction?: ProactiveDraftedActionGlobalView;
    readonly fingerprint: string;
    readonly id: string;
    readonly severity: "important" | "info" | "urgent";
    readonly snoozedUntil?: string;
    readonly source:
      "calendar" | "email" | "follow_ups" | "github" | "system" | "web";
    readonly status: "approved" | "dismissed" | "snoozed" | "unread";
    readonly summary: string;
    readonly title: string;
    readonly updatedAt: string;
  }

  interface ProactiveHeartbeatRunGlobalView {
    readonly checkedSources: readonly string[];
    readonly note?: string;
    readonly outcome:
      | "error"
      | "no_reply"
      | "skipped_paused"
      | "skipped_quiet_hours"
      | "surfaced";
    readonly ranAt: string;
    readonly runId: string;
    readonly surfacedCount: number;
  }

  interface ProactiveStateGlobalView {
    readonly activeItems: readonly ProactiveInboxItemGlobalView[];
    readonly config: ProactiveHeartbeatConfigGlobalView;
    readonly items: readonly ProactiveInboxItemGlobalView[];
    readonly lastRun: ProactiveHeartbeatRunGlobalView | null;
    readonly recentRuns: readonly ProactiveHeartbeatRunGlobalView[];
    readonly unreadCount: number;
  }

  interface ProactiveApproveResultGlobalView {
    readonly draftedAction?: ProactiveDraftedActionGlobalView;
    readonly item: ProactiveInboxItemGlobalView;
    readonly prompt: string;
    readonly requiresApproval: true;
  }

  interface LocalResourceStatusGlobalView {
    readonly activeHeavyBuilds: readonly {
      readonly guardId: string;
      readonly kind: "android_emulator" | "custom" | "gradle" | "xcode";
      readonly label: string;
      readonly startedAt: string;
    }[];
    readonly activeLease: {
      readonly acquiredAt: string;
      readonly allocatedContextTokens: number;
      readonly estimatedMemoryMb?: number;
      readonly lastTouchedAt: string;
      readonly leaseId: string;
      readonly modelId: string;
      readonly providerId: string;
      readonly reason?: string;
    } | null;
    readonly disposed: boolean;
    readonly externalStorage: {
      readonly enabled: boolean;
      readonly externalRootPath: string | null;
      readonly internalAppPath?: string;
      readonly internalUserDataPath?: string;
      readonly modelsPath: string | null;
      readonly modelsSubdir: string;
      readonly platform: string;
      readonly repositoriesPath: string | null;
      readonly repositoriesSubdir: string;
      readonly systemDrive?: string;
    };
    readonly freeMemoryMb: number;
    readonly freePercent: number;
    readonly heavyBuildActive: boolean;
    readonly heavyBuildCooldownUntil: string | null;
    readonly highSwap: boolean;
    readonly lastPressureSampleAt: string | null;
    readonly limaLastPausedAt: string | null;
    readonly limaLastPauseReason: string | null;
    readonly limaPaused: boolean;
    readonly loadedModel: {
      readonly active: boolean;
      readonly allocatedContextTokens: number;
      readonly estimatedMemoryMb?: number;
      readonly lastUsedAt: string;
      readonly loadedAt: string;
      readonly modelId: string;
      readonly providerId: string;
    } | null;
    readonly monitoringActive: boolean;
    readonly pendingLeaseCount: number;
    readonly platform: string;
    readonly pressureLevel: "critical" | "normal" | "warn";
    readonly recommendedContextTokens: number;
    readonly schemaVersion: 1;
    readonly swapUsedMb: number;
    readonly totalMemoryMb: number;
  }

  interface LocalResourcesHeavyBuildResultView {
    readonly guardId: string;
    readonly kind: "android_emulator" | "custom" | "gradle" | "xcode";
    readonly label: string;
    readonly limaPaused: boolean;
    readonly limaSkippedReason?: string;
    readonly startedAt: string;
    readonly status: LocalResourceStatusGlobalView;
    readonly unloadedModel: {
      readonly modelId: string;
      readonly providerId: string;
    } | null;
  }

  interface ComputerControlStateGlobalView {
    readonly active: boolean;
    readonly activeProcessName?: string;
    readonly activeWindowTitle?: string;
    readonly ephemeralScreenshotCount: number;
    readonly hotkey: string;
    readonly lastAction?: string;
    readonly stoppedReason?: string;
    readonly uipiBlocked?: boolean;
  }

  type PersistentAgentRoleTemplateId =
    | "business_analyst"
    | "chief_of_staff"
    | "custom"
    | "engineering_lead"
    | "marketing_manager"
    | "operations_admin"
    | "personal_assistant"
    | "qa_director"
    | "research_scientist"
    | "sales_outreach";

  type PersistentAgentMemoryScope =
    "agent_private" | "project" | "user_private";

  type PersistentAgentTriggerKind =
    | "heartbeat_business"
    | "heartbeat_calendar"
    | "heartbeat_email"
    | "heartbeat_follow_ups"
    | "heartbeat_github"
    | "heartbeat_web"
    | "manual"
    | "schedule";

  interface PersistentAgentTriggerView {
    readonly cooldownMinutes: number;
    readonly enabled: boolean;
    readonly id: string;
    readonly kind: PersistentAgentTriggerKind;
    readonly lastTriggeredAt?: string;
    readonly scheduleId?: string;
  }

  interface PersistentAgentBudgetView {
    readonly maxCostUsdCentsPerDay: number;
    readonly maxCostUsdCentsPerRun: number;
    readonly maxRunsPerDay: number;
  }

  interface PersistentAgentProfileView {
    readonly approvedTools: readonly string[];
    readonly assignedProjectIds: readonly string[];
    readonly budget: PersistentAgentBudgetView;
    readonly createdAt: string;
    readonly id: string;
    readonly instructions: string;
    readonly lastRunAt?: string;
    readonly maxDelegationDepth: number;
    readonly memoryScope: PersistentAgentMemoryScope;
    readonly modelPreference?: {
      readonly modelId: string;
      readonly providerId: string;
    };
    readonly name: string;
    readonly nonGoals: readonly string[];
    readonly permittedFolderIds: readonly string[];
    readonly purpose: string;
    readonly responsibilities: readonly string[];
    readonly roleTemplate: PersistentAgentRoleTemplateId;
    readonly runsToday: number;
    readonly scheduleId?: string;
    readonly schemaVersion: 1;
    readonly sharedProjectMemoryIds: readonly string[];
    readonly spentTodayUsdCents: number;
    readonly status: "active" | "paused";
    readonly triggers: readonly PersistentAgentTriggerView[];
    readonly updatedAt: string;
  }

  interface PersistentAgentTemplateView {
    readonly defaultApprovedTools: readonly string[];
    readonly defaultBudget: PersistentAgentBudgetView;
    readonly defaultInstructions: string;
    readonly defaultMaxDelegationDepth: number;
    readonly defaultMemoryScope: PersistentAgentMemoryScope;
    readonly defaultNonGoals: readonly string[];
    readonly defaultResponsibilities: readonly string[];
    readonly label: string;
    readonly purpose: string;
    readonly roleTemplate: PersistentAgentRoleTemplateId;
  }

  interface CreatePersistentAgentInput {
    readonly approvedTools?: readonly string[];
    readonly assignedProjectIds?: readonly string[];
    readonly budget?: Partial<PersistentAgentBudgetView>;
    readonly instructions?: string;
    readonly maxDelegationDepth?: number;
    readonly memoryScope?: PersistentAgentMemoryScope;
    readonly modelPreference?: {
      readonly modelId: string;
      readonly providerId: string;
    };
    readonly name: string;
    readonly nonGoals?: readonly string[];
    readonly permittedFolderIds?: readonly string[];
    readonly purpose?: string;
    readonly responsibilities?: readonly string[];
    readonly roleTemplate: PersistentAgentRoleTemplateId;
    readonly sharedProjectMemoryIds?: readonly string[];
    readonly triggers?: readonly PersistentAgentTriggerView[];
  }

  interface UpdatePersistentAgentInput extends Partial<CreatePersistentAgentInput> {
    readonly status?: "active" | "paused";
  }

  interface PersistentAgentMemoryView {
    readonly agentId: string;
    readonly classification:
      "confidential" | "internal" | "public" | "restricted";
    readonly content: string;
    readonly createdAt: string;
    readonly id: string;
    readonly projectId?: string;
    readonly provenance: string;
    readonly scope: PersistentAgentMemoryScope;
  }

  interface PersistentAgentActivityView {
    readonly agentId: string;
    readonly agentName: string;
    readonly costUsdCents: number;
    readonly createdAt: string;
    readonly delegatedByAgentId?: string;
    readonly id: string;
    readonly kind:
      | "briefing"
      | "delegation"
      | "paused"
      | "permission_revoked"
      | "resumed"
      | "run"
      | "trigger";
    readonly status: "blocked" | "completed" | "denied" | "failed";
    readonly summary: string;
  }

  interface PersistentAgentRunResultView {
    readonly activity: PersistentAgentActivityView;
    readonly blockedReason?: string;
    readonly outputText: string;
  }

  interface ChiefOfStaffSourceCoverageView {
    readonly account?: string;
    readonly checkedAt?: string;
    readonly detail?: string;
    readonly source: "inbox" | "calendar" | "commitments" | "specialists";
    readonly status:
      | "fresh"
      | "ok"
      | "off"
      | "paused"
      | "never_checked"
      | "stale"
      | "partial"
      | "failed"
      | "unavailable"
      | "not_connected"
      | "demo";
    readonly windowLabel?: string;
  }

  interface ChiefOfStaffDelegationProposalView {
    readonly attemptId?: string;
    readonly blockedReason?: string;
    readonly estimatedCostUsdCents: number;
    readonly hidden?: boolean;
    readonly id: string;
    readonly objective: string;
    readonly rationale: string;
    readonly requiresOwnerApproval: true;
    readonly resultId?: string;
    readonly resultSummary?: string;
    readonly roleTemplate: PersistentAgentRoleTemplateId;
    readonly status?:
      | "pending"
      | "claimed"
      | "approved"
      | "blocked"
      | "interrupted"
      | "dismissed"
      | "completed"
      | "failed";
    readonly targetAgentId?: string;
    readonly targetAgentName: string;
  }

  interface ChiefOfStaffBriefingSectionView {
    readonly items: readonly string[];
    readonly kind: "today" | "waiting" | "commitments" | "moved" | "decisions";
    readonly title: string;
  }

  interface ChiefOfStaffBriefingView {
    readonly activeProjectCount: number;
    readonly activeSpecialistCount: number;
    readonly agentId?: string;
    readonly coverage?: readonly ChiefOfStaffSourceCoverageView[];
    readonly dismissedProposalIds?: readonly string[];
    readonly generatedAt: string;
    readonly headline?: string;
    readonly pendingInboxCount: number;
    readonly priorities: readonly string[];
    readonly proposals: readonly ChiefOfStaffDelegationProposalView[];
    readonly sections?: readonly ChiefOfStaffBriefingSectionView[];
    readonly spentTodayUsdCents: number;
    readonly summary: string;
    readonly usedAiSynthesis?: boolean;
  }

  type CloudBriefingScheduleKindView = "daily" | "weekdays" | "weekly";

  interface CloudBriefingRecordView {
    readonly createdAt?: string;
    readonly dayOfWeek?: number | null;
    readonly enabled: boolean;
    readonly hourUtc: number;
    readonly id: string;
    readonly includeConnectorIds: readonly string[];
    readonly includeWeather: boolean;
    readonly lastRunAt?: string | null;
    readonly localHour?: number;
    readonly localMinute?: number;
    readonly minuteUtc: number;
    readonly nextRunAt?: string | null;
    readonly pausedReason?: string | null;
    readonly promptTemplate?: string | null;
    readonly scheduleKind: CloudBriefingScheduleKindView;
    readonly timezone?: string;
    readonly title: string;
    readonly updatedAt?: string;
    readonly weatherLocation?: string | null;
  }

  interface CloudBriefingSaveInputView {
    readonly dayOfWeek?: number | null;
    readonly enabled?: boolean;
    readonly hourUtc?: number;
    readonly id?: string;
    readonly includeConnectorIds?: readonly string[];
    readonly includeWeather?: boolean;
    readonly localHour?: number;
    readonly localMinute?: number;
    readonly minuteUtc?: number;
    readonly promptTemplate?: string | null;
    readonly scheduleKind: CloudBriefingScheduleKindView;
    readonly timezone?: string;
    readonly title: string;
    readonly weatherLocation?: string | null;
  }

  interface CloudBriefingRunRecordView {
    readonly briefingId: string;
    readonly contentMarkdown: string;
    readonly createdAt: string;
    readonly expiresAt: string;
    readonly runId: string;
    readonly status: "completed" | "failed" | "partial" | "skipped";
    readonly title: string;
  }

  interface CloudBriefingPushSummaryView {
    readonly configured?: boolean;
    readonly failed: number;
    readonly sent: number;
    readonly skippedQuietHours: number;
  }

  interface CloudBriefingsListStateView {
    readonly available: boolean;
    readonly briefings: readonly CloudBriefingRecordView[];
    readonly error?: string;
    readonly hasPaidPlan: boolean;
  }
}
