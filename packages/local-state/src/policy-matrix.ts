export const R3_POLICY_VERSION = "2026-09-13" as const;

export type LocalStatePolicyMode =
  | "append_only_history"
  | "append_only_history_with_projection"
  | "replaceable_current"
  | "immutable_history"
  | "immutable_history_with_window"
  | "legacy_v1_only";

export interface LocalStatePolicyEntry {
  readonly table: string;
  readonly description: string;
  readonly matchesResource: (resourceId: string) => boolean;
  readonly policy: LocalStatePolicyMode;
  readonly policyVersion: string;
}

const SAFE_IDENTIFIER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isValidIdentifier(value: string): boolean {
  return SAFE_IDENTIFIER_RE.test(value);
}

export const LOCAL_STATE_POLICY_MATRIX: readonly LocalStatePolicyEntry[] = [
  // Task Runtime
  {
    table: "task_events",
    description: "Append-only hash chain with full TaskStateV2 projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "task_index_v2",
    description: "Replaceable current tasks index",
    matchesResource: (id) => id === "tasks",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Trusted Actions
  {
    table: "trusted_actions",
    description: "Append-only hash chain with full action ledger projection",
    matchesResource: (id) => id === "action_ledger",
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },

  // Chat Loop
  {
    table: "chat_loop_v1",
    description: "Append-only hash chain with full loop projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "founder.settings_v1",
    description:
      "Current owner settings: limits, tools, MCP servers, routes, usage, model scorecard, monthly spend alert, code workspaces, confidential cloud opt-in, unknown-price orchestration, orchestration concurrency, Claude CLI MCP connectors, computer control, private details for forms",
    matchesResource: (id) =>
      [
        "allow-subscription-cli-unattended",
        "allow-unknown-priced-orchestration",
        "allow-unknown-priced-providers",
        "always-allowed-tools",
        "auto-routing-mode",
        "autonomous-eval-policy",
        "browser-control",
        "bypass-permissions",
        "chat-limits",
        "claude-cli-mcp-connectors",
        "code-workspaces",
        "code-workspace-selections",
        "companion-config",
        "computer-control",
        "confidential-cloud-blocked-providers",
        "confidential-cloud-providers",
        "disabled-providers",
        "external-routing-priors",
        "external-routing-priors-enabled",
        "git-author",
        "local-cli-default-models",
        "mcp-servers",
        "model-scorecard",
        "monthly-spend-alert",
        "onboarding-state",
        "orchestration-concurrency",
        "persistent-agent-activity-v1",
        "persistent-agent-memories-v1",
        "persistent-agents-v1",
        "chief-of-staff-state-v1",
        "private-details",
        "provider-cooldowns-v1",
        "rolling-spend-caps",
        "route-table",
        "regional-preferences-v1",
        "routing-policy-v2",
        "routing-preset",
        "standing-tool-permissions",
        "tool-approval-migration-notice-v1",
        "usage-log",
        "workforce-policy-v1",
      ].includes(id),
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "founder.project_decisions_v1",
    description: "Replaceable current project decision log",
    matchesResource: (id) => id === "decisions",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "chat_loop_index_v1",
    description: "Replaceable current loop run index per conversation",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Chat Run
  {
    table: "chat.run.v1",
    description:
      "Append-only chat run revision chain with latest-record projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "chat.run.index.v1",
    description: "Replaceable current run ID index per conversation",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "chat.run.metadata.v1",
    description:
      "Replaceable current rich per-run display metadata (tool steps, thinking, route, author)",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "companion.chat.receipt.v1",
    description:
      "Encrypted acceptance receipt for an authenticated companion submission",
    matchesResource: (id) => /^[a-f0-9]{64}$/u.test(id),
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Scheduled Tasks
  {
    table: "scheduled_tasks",
    description:
      "Append-only mutation history with full schedule catalogue projection",
    matchesResource: (id) => id === "schedule_catalogue",
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "scheduled_tasks",
    description:
      "Append-only run transition history with projected current runs",
    matchesResource: (id) => /^runs_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id),
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },

  // Google Connector State
  {
    table: "google_connector_state",
    description:
      "Append-only state history with full GoogleRepositoryStateV1 projection",
    matchesResource: (id) => id === "google_connector_catalogue",
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },

  // Microsoft Evidence
  {
    table: "microsoft_evidence_v3",
    description: "Replaceable current evidence snapshot",
    matchesResource: (id) => id === "evidence",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Reviews
  {
    table: "review_runs_v1",
    description:
      "Immutable run history with bounded latest-32 window projection",
    matchesResource: (id) => id === "runs",
    policy: "immutable_history_with_window",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "review_decisions_v1",
    description:
      "Append-only decision changes with current per-run decision-map projection",
    matchesResource: (id) => id === "decisions",
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },

  // Conversation and Context
  {
    table: "conversation.snapshot",
    description: "Replaceable current conversation checkpoint",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "conversation.index",
    description: "Replaceable current conversation index",
    matchesResource: (id) => id === "conversations",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "conversation.lifecycle",
    description: "Append-only lifecycle history",
    matchesResource: isValidIdentifier,
    policy: "append_only_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "conversation.classification-attestation",
    description: "Append-only attestations",
    matchesResource: isValidIdentifier,
    policy: "append_only_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "context.metadata",
    description: "Replaceable current context metadata",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Founder State legacy fallbacks (legacy V1 only)
  {
    table: "founder.preferences",
    description: "Legacy fallback source for principal preferences",
    matchesResource: (id) =>
      id === "appearance" || id === "web-research" || id === "automatic-memory",
    policy: "legacy_v1_only",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "memory.snapshot",
    description: "Legacy fallback source for principal memory (frozen V1)",
    matchesResource: (id) => id === "memory",
    policy: "legacy_v1_only",
    policyVersion: R3_POLICY_VERSION,
  },

  // Public Evidence Receipts
  {
    table: "public_evidence_receipt_events_v1",
    description: "Immutable fixed three-event chain per receipt run",
    matchesResource: (id) => /^public_evidence_receipt_[0-9a-f]{32}$/.test(id),
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "public_evidence_receipt_index_v1",
    description: "Replaceable current receipt-run index per conversation",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Document Engine Artifacts
  {
    table: "artifact_record_v1",
    description: "Replaceable current artifact record",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "artifact_index_v1",
    description: "Replaceable current artifact index",
    matchesResource: (id) => id === "artifacts",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "generated_artifact_index_v2",
    description: "Replaceable current generated artifacts index",
    matchesResource: (id) => id === "generated_artifacts",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Workspace Files
  {
    table: "workspace_file_records_v1",
    description: "Replaceable current workspace file metadata",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "workspace_file_index_v1",
    description: "Replaceable current workspace files index",
    matchesResource: (id) => id === "workspace_files",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Development Agent
  {
    table: "desktop_development_agent_state",
    description: "Replaceable current development agent state",
    matchesResource: (id) => id === "current_development_agent",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "development_repository_grants",
    description: "Immutable one-row custody record",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "development_worktree_custody",
    description: "Append-only custody transitions with latest projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "development_egress_consents",
    description: "Append-only consent history with latest projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_confidential_repository_egress_consents_v1",
    description: "Append-only mutation history with latest projection",
    matchesResource: isValidIdentifier,
    policy: "append_only_history_with_projection",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_confidential_repository_egress_consent_index_v1",
    description: "Replaceable bounded confidential egress consent index",
    matchesResource: (id) => id === "confidential_repository_egress_consents",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_github_connection_reconciliation_journal_v1",
    description: "Append-only reconciliation journal history",
    matchesResource: isValidIdentifier,
    policy: "append_only_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_github_connection_reconciliation_journal_index_v1",
    description: "Replaceable bounded reconciliation journal index",
    matchesResource: (id) => id === "github_connection_reconciliation_journals",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Developer Intelligence Replaceable Current
  {
    table: "developer_connection_profiles_v1",
    description: "Replaceable current connection profiles",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_connection_profile_index_v1",
    description: "Replaceable current connection profile index",
    matchesResource: (id) => id === "connection_profiles",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_resource_grants_v1",
    description: "Replaceable current resource grants",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_resource_grant_index_v1",
    description: "Replaceable current resource grant index",
    matchesResource: (id) => id === "resource_grants",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_permission_snapshots_v1",
    description: "Replaceable current permission snapshots",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_connector_health_v1",
    description: "Replaceable current connector health",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_github_discovery_cache_v1",
    description: "Replaceable current discovery cache",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_repository_grant_health_v1",
    description: "Replaceable current grant health",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_account_connection_migrations_v1",
    description: "Replaceable current account connection migrations",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_connector_cursors_v1",
    description: "Replaceable current connector cursors",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_state_v1",
    description: "Replaceable current evidence state",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_index_v1",
    description: "Replaceable current evidence index",
    matchesResource: (id) =>
      id === "evidence_index" || id === "evidence_envelopes",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_snapshot_state_v1",
    description: "Replaceable current evidence snapshot state",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_snapshot_index_v1",
    description: "Replaceable current evidence snapshot index",
    matchesResource: (id) => id === "evidence_snapshots",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_working_set_reconciliation_v1",
    description: "Replaceable current working set reconciliation",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_microsoft_bridge_v1",
    description: "Replaceable current Microsoft bridge",
    matchesResource: (id) => id === "microsoft_bridge",
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_repository_indexes_v1",
    description: "Replaceable current repository index",
    matchesResource: isValidIdentifier,
    policy: "replaceable_current",
    policyVersion: R3_POLICY_VERSION,
  },

  // Immutable Exact-History Tables (no V2 mode, exact history retained)
  {
    table: "developer_evidence_payloads_v1",
    description: "Immutable evidence payloads",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_envelopes_v1",
    description: "Immutable evidence envelopes",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_snapshots_v1",
    description: "Immutable evidence snapshots",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_by_snapshot_v1",
    description: "Immutable evidence by snapshot",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_summary_v1",
    description: "Immutable evidence summaries",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_evidence_generations_v1",
    description: "Immutable evidence generations",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "developer_repository_index_commits_v1",
    description: "Immutable repository index commits",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "artifact_version_v1",
    description: "Immutable artifact version metadata",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "artifact_bytes_v1",
    description: "Immutable artifact bytes content",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "artifact_manifest_v1",
    description: "Immutable artifact manifests",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "artifact_verification_v1",
    description: "Immutable artifact verification records",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "template_definition_v1",
    description: "Immutable template definitions",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "template_bytes_v1",
    description: "Immutable template bytes content",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "generated_artifact_bundle_v2",
    description: "Immutable generated artifact bundle",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "workspace_file_embeddings_v1",
    description: "Immutable chunk vectors per file revision and model",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
  {
    table: "workspace_file_content_v1",
    description: "Immutable workspace file content",
    matchesResource: isValidIdentifier,
    policy: "immutable_history",
    policyVersion: R3_POLICY_VERSION,
  },
] as const;

export function resolveLocalStatePolicy(
  table: string,
  resourceId: string,
): LocalStatePolicyEntry | undefined {
  return LOCAL_STATE_POLICY_MATRIX.find(
    (entry) => entry.table === table && entry.matchesResource(resourceId),
  );
}
