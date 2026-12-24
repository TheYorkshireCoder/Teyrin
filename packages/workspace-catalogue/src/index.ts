import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION,
  assertPrincipalScopeV1,
  assertWorkspaceCatalogueV1,
  assertWorkspaceEventV1,
  assertWorkspaceMutationRequestV1,
  assertWorkspaceName,
  type PrincipalScopeV1,
  type WorkspaceCatalogueV1,
  type WorkspaceEventTypeV1,
  type WorkspaceEventV1,
  type WorkspaceMutationRequestV1,
  type WorkspaceMutationResultV1,
  type WorkspaceRecordV1,
  type WorkspaceSummaryV1,
} from "@teyrin/contracts";

export * from "./project-catalogue.js";

const SCHEMA_VERSION = "2026-08-13";
export const PRINCIPAL_STATE_POLICY_VERSION = "2026-09-13" as const;
const LEGACY_WORKSPACE_ID = "founder_workspace";

export type PrincipalStateReadResult<T> =
  | { readonly status: "absent" }
  | {
      readonly revision: number;
      readonly status: "present";
      readonly updatedAt: string;
      readonly value: T;
    };

export interface WorkspaceCatalogueProfileKey {
  readonly key: Uint8Array;
  readonly keyId: string;
}

export interface WorkspaceCatalogueKeyProvider {
  getProfileKey(profileId: string): WorkspaceCatalogueProfileKey;
}

export interface WorkspaceCatalogueRepositoryOptions {
  readonly databasePath: string;
  readonly keyProvider: WorkspaceCatalogueKeyProvider;
  readonly now?: () => Date;
  readonly principal: PrincipalScopeV1;
  readonly profileId: string;
}

export class WorkspaceCatalogueConflictError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkspaceCatalogueConflictError";
  }
}

export class WorkspaceCatalogueIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "WorkspaceCatalogueIntegrityError";
  }
}

type EncryptedRow = {
  ciphertext: Uint8Array;
  key_id: string;
  nonce: Uint8Array;
  payload_hash: string;
};

export class WorkspaceCatalogueRepository {
  readonly #database: DatabaseSync;
  readonly #key: Buffer;
  readonly #keyId: string;
  readonly #now: () => Date;
  readonly #principalKey: string;
  readonly principal: PrincipalScopeV1;

  public constructor(options: WorkspaceCatalogueRepositoryOptions) {
    assertPrincipalScopeV1(options.principal);
    assertIdentifier(options.profileId, "Workspace profileId");
    const supplied = options.keyProvider.getProfileKey(options.profileId);
    if (supplied.key.byteLength !== 32) {
      throw new TypeError("Workspace catalogue key must be 32 bytes.");
    }
    assertIdentifier(supplied.keyId, "Workspace catalogue keyId");
    this.#key = Buffer.from(supplied.key);
    this.#keyId = supplied.keyId;
    this.#now = options.now ?? (() => new Date());
    this.principal = { ...options.principal };
    this.#principalKey = this.#derive(
      "principal",
      stableJson(this.principal),
      options.profileId,
    );
    const databasePath = resolve(options.databasePath);
    mkdirSync(dirname(databasePath), { recursive: true });
    this.#database = new DatabaseSync(databasePath, {
      allowExtension: false,
      enableForeignKeyConstraints: true,
    });
    this.#database.exec("PRAGMA journal_mode = WAL");
    this.#database.exec("PRAGMA synchronous = FULL");
    this.#database.exec("PRAGMA foreign_keys = ON");
    this.#database.exec("PRAGMA trusted_schema = OFF");
    this.#database.exec("PRAGMA busy_timeout = 5000");
    this.#database.exec(`
      CREATE TABLE IF NOT EXISTS workspace_catalogues (
        principal_key TEXT PRIMARY KEY,
        revision INTEGER NOT NULL CHECK (revision > 0),
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS workspace_events (
        principal_key TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        idempotency_lookup TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        event_hash TEXT NOT NULL,
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        PRIMARY KEY (principal_key, revision),
        UNIQUE (principal_key, idempotency_lookup)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS principal_state (
        principal_key TEXT NOT NULL,
        resource TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_key, resource, sequence)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS principal_state_authority_v2 (
        principal_key TEXT NOT NULL,
        resource TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('legacy_v1', 'current_v2')),
        policy_version TEXT NOT NULL,
        source_sequence INTEGER NOT NULL CHECK (source_sequence >= 0),
        revision INTEGER NOT NULL CHECK (revision >= 0),
        current_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        key_id TEXT NOT NULL,
        authority_hmac TEXT NOT NULL,
        PRIMARY KEY (principal_key, resource)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS principal_state_current_v2 (
        principal_key TEXT NOT NULL,
        resource TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL,
        ciphertext BLOB NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_key, resource)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS principal_state_migration_jobs_v2 (
        principal_key TEXT NOT NULL,
        resource TEXT NOT NULL,
        phase TEXT NOT NULL,
        cursor TEXT,
        policy_version TEXT NOT NULL,
        job_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (principal_key, resource)
      ) STRICT;
    `);
    const integrity = this.#database.prepare("PRAGMA integrity_check").get() as
      { integrity_check?: unknown } | undefined;
    if (integrity?.integrity_check !== "ok") {
      this.#database.close();
      throw new WorkspaceCatalogueIntegrityError(
        "Workspace catalogue integrity check failed.",
      );
    }
  }

  public close(): void {
    this.#database.close();
  }

  public initializeLegacy(): WorkspaceCatalogueV1 {
    const existing = this.getCatalogue(false);
    if (existing) return existing;
    const now = this.#now().toISOString();
    const workspace: WorkspaceRecordV1 = {
      createdAt: now,
      id: LEGACY_WORKSPACE_ID,
      name: "Personal workspace",
      owner: this.principal,
      revision: 1,
      status: "active",
      updatedAt: now,
    };
    const catalogue: WorkspaceCatalogueV1 = {
      activeSelection: {
        selectedAt: now,
        workspaceEpoch: 1,
        workspaceId: workspace.id,
      },
      contractVersion: WORKSPACE_CATALOGUE_V1_CONTRACT_VERSION,
      principal: this.principal,
      revision: 1,
      workspaces: [workspace],
    };
    return this.#transaction(() => {
      if (this.getCatalogue(false)) return this.getCatalogue();
      this.#writeCatalogue(catalogue);
      this.#appendEvent(catalogue, "workspace.migrated", workspace.id, {
        expectedRevision: 1,
        idempotencyKey: "legacy_founder_workspace_migration_v1",
        workspaceId: workspace.id,
      });
      return catalogue;
    });
  }

  public getCatalogue(): WorkspaceCatalogueV1;
  public getCatalogue(required: true): WorkspaceCatalogueV1;
  public getCatalogue(required: false): WorkspaceCatalogueV1 | undefined;
  public getCatalogue(required = true): WorkspaceCatalogueV1 | undefined {
    const row = this.#database
      .prepare(
        "SELECT key_id, nonce, ciphertext, payload_hash FROM workspace_catalogues WHERE principal_key = ?",
      )
      .get(this.#principalKey) as EncryptedRow | undefined;
    if (!row) {
      if (required) {
        throw new WorkspaceCatalogueIntegrityError(
          "Workspace catalogue has not been initialized.",
        );
      }
      return undefined;
    }
    const catalogue = this.#decrypt<WorkspaceCatalogueV1>(
      row,
      this.#aad("catalogue", "current", 1),
    );
    assertWorkspaceCatalogueV1(catalogue);
    if (!samePrincipal(catalogue.principal, this.principal)) {
      throw new WorkspaceCatalogueIntegrityError(
        "Workspace catalogue principal does not match.",
      );
    }
    this.#verifyEvents(catalogue.revision);
    return catalogue;
  }

  public list(): readonly WorkspaceSummaryV1[] {
    const catalogue = this.getCatalogue();
    return catalogue.workspaces
      .map((workspace) => summary(catalogue, workspace))
      .sort((left, right) =>
        left.selected === right.selected
          ? left.name.localeCompare(right.name)
          : left.selected
            ? -1
            : 1,
      );
  }

  public create(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    assertWorkspaceMutationRequestV1(request);
    if (request.workspaceId !== undefined || request.name === undefined) {
      throw new TypeError("Create workspace accepts a name only.");
    }
    return this.#mutate(request, "workspace.created", (catalogue, now) => {
      assertWorkspaceName(request.name);
      const workspace: WorkspaceRecordV1 = {
        createdAt: now,
        id: `workspace_${randomUUID()}`,
        name: request.name.trim(),
        owner: this.principal,
        revision: 1,
        status: "active",
        updatedAt: now,
      };
      return {
        catalogue: {
          ...catalogue,
          revision: catalogue.revision + 1,
          workspaces: [...catalogue.workspaces, workspace],
        },
        workspace,
      };
    });
  }

  public select(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.#workspaceMutation(
      request,
      "workspace.selected",
      (catalogue, workspace, now) => ({
        catalogue: {
          ...catalogue,
          activeSelection: {
            selectedAt: now,
            workspaceEpoch: catalogue.activeSelection.workspaceEpoch + 1,
            workspaceId: workspace.id,
          },
          revision: catalogue.revision + 1,
        },
        workspace,
      }),
      { requireActive: true },
    );
  }

  public rename(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    if (request.name === undefined)
      throw new TypeError("Workspace name is required.");
    assertWorkspaceName(request.name);
    return this.#workspaceMutation(
      request,
      "workspace.renamed",
      (catalogue, workspace, now) => {
        const changed = {
          ...workspace,
          name: request.name!.trim(),
          revision: workspace.revision + 1,
          updatedAt: now,
        };
        return {
          catalogue: replaceWorkspace(catalogue, changed),
          workspace: changed,
        };
      },
    );
  }

  public archive(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.#workspaceMutation(
      request,
      "workspace.archived",
      (catalogue, workspace, now) => {
        if (workspace.id === catalogue.activeSelection.workspaceId) {
          throw new WorkspaceCatalogueConflictError(
            "Select another workspace before archiving this one.",
          );
        }
        if (
          catalogue.workspaces.filter((item) => item.status === "active")
            .length <= 1
        ) {
          throw new WorkspaceCatalogueConflictError(
            "The last active workspace cannot be archived.",
          );
        }
        const changed = {
          ...workspace,
          revision: workspace.revision + 1,
          status: "archived" as const,
          updatedAt: now,
        };
        return {
          catalogue: replaceWorkspace(catalogue, changed),
          workspace: changed,
        };
      },
      { requireActive: true },
    );
  }

  public restore(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.#workspaceMutation(
      request,
      "workspace.restored",
      (catalogue, workspace, now) => {
        if (workspace.status !== "archived")
          throw new WorkspaceCatalogueConflictError(
            "Workspace is not archived.",
          );
        const changed = {
          ...workspace,
          revision: workspace.revision + 1,
          status: "active" as const,
          updatedAt: now,
        };
        return {
          catalogue: replaceWorkspace(catalogue, changed),
          workspace: changed,
        };
      },
    );
  }

  public readPrincipalStateResult<T>(
    resource: string,
  ): PrincipalStateReadResult<T> {
    assertIdentifier(resource, "Principal state resource");

    const authorityRow = this.#database
      .prepare(
        "SELECT * FROM principal_state_authority_v2 WHERE principal_key = ? AND resource = ?",
      )
      .get(this.#principalKey, resource) as
      | {
          authority_hmac: string;
          current_hash: string;
          key_id: string;
          mode: string;
          policy_version: string;
          resource: string;
          revision: number;
          source_sequence: number;
          updated_at: string;
        }
      | undefined;

    if (authorityRow) {
      this.#verifyPrincipalAuthorityHmac(authorityRow);
      if (authorityRow.mode === "current_v2") {
        const row = this.#database
          .prepare(
            "SELECT * FROM principal_state_current_v2 WHERE principal_key = ? AND resource = ?",
          )
          .get(this.#principalKey, resource) as
          | (EncryptedRow & {
              created_at: string;
              revision: number;
              updated_at: string;
            })
          | undefined;

        if (!row) {
          throw new WorkspaceCatalogueIntegrityError(
            "Current row missing for cutover current_v2 principal state.",
          );
        }
        if (
          row.payload_hash !== authorityRow.current_hash ||
          row.revision !== authorityRow.revision
        ) {
          throw new WorkspaceCatalogueIntegrityError(
            "Current row hash or revision mismatch with principal authority.",
          );
        }
        const value = this.#decrypt<T>(
          row,
          this.#aad("principal-state-v2", resource, row.revision),
        );
        return {
          revision: row.revision,
          status: "present",
          updatedAt: row.updated_at,
          value,
        };
      }

      // mode === "legacy_v1"
      const legacyRow = this.#database
        .prepare(
          "SELECT key_id, nonce, ciphertext, payload_hash, sequence, updated_at FROM principal_state WHERE principal_key = ? AND resource = ? ORDER BY sequence DESC LIMIT 1",
        )
        .get(this.#principalKey, resource) as
        (EncryptedRow & { sequence: number; updated_at: string }) | undefined;

      if (!legacyRow) {
        return { status: "absent" };
      }
      const value = this.#decrypt<T>(
        legacyRow,
        this.#aad("principal-state", resource, legacyRow.sequence),
      );
      return {
        revision: legacyRow.sequence,
        status: "present",
        updatedAt: legacyRow.updated_at,
        value,
      };
    }

    // No authority row: check if legacy row exists
    const legacyRow = this.#database
      .prepare(
        "SELECT key_id, nonce, ciphertext, payload_hash, sequence, updated_at FROM principal_state WHERE principal_key = ? AND resource = ? ORDER BY sequence DESC LIMIT 1",
      )
      .get(this.#principalKey, resource) as
      (EncryptedRow & { sequence: number; updated_at: string }) | undefined;

    if (!legacyRow) {
      return { status: "absent" };
    }
    const value = this.#decrypt<T>(
      legacyRow,
      this.#aad("principal-state", resource, legacyRow.sequence),
    );
    return {
      revision: legacyRow.sequence,
      status: "present",
      updatedAt: legacyRow.updated_at,
      value,
    };
  }

  public readPrincipalState<T>(resource: string): T | undefined {
    const result = this.readPrincipalStateResult<T>(resource);
    return result.status === "present" ? result.value : undefined;
  }

  public writePrincipalState<T>(resource: string, payload: T): void {
    assertIdentifier(resource, "Principal state resource");
    this.#transaction(() => {
      const authorityRow = this.#database
        .prepare(
          "SELECT * FROM principal_state_authority_v2 WHERE principal_key = ? AND resource = ?",
        )
        .get(this.#principalKey, resource) as
        | {
            authority_hmac: string;
            current_hash: string;
            key_id: string;
            mode: string;
            policy_version: string;
            resource: string;
            revision: number;
            source_sequence: number;
            updated_at: string;
          }
        | undefined;

      if (authorityRow) {
        this.#verifyPrincipalAuthorityHmac(authorityRow);
        if (authorityRow.mode === "current_v2") {
          this.#writePrincipalStateCurrentV2(
            resource,
            payload,
            authorityRow.revision + 1,
            authorityRow.source_sequence,
          );
          return;
        }
      }

      const row = this.#database
        .prepare(
          "SELECT MAX(sequence) AS sequence FROM principal_state WHERE principal_key = ? AND resource = ?",
        )
        .get(this.#principalKey, resource) as { sequence: number | null };
      const sequence = (row.sequence ?? 0) + 1;
      const encrypted = this.#encrypt(
        payload,
        this.#aad("principal-state", resource, sequence),
      );
      this.#database
        .prepare(
          "INSERT INTO principal_state (principal_key, resource, sequence, key_id, nonce, ciphertext, payload_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          this.#principalKey,
          resource,
          sequence,
          this.#keyId,
          encrypted.nonce,
          encrypted.ciphertext,
          encrypted.payloadHash,
          this.#now().toISOString(),
        );
    });
  }

  public writePrincipalStateV2<T>(
    resource: string,
    payload: T,
    options: {
      expectedRevision?: number;
      seededFromLocalState?: boolean;
      sourceSequence?: number;
    } = {},
  ): { revision: number; updatedAt: string } {
    assertIdentifier(resource, "Principal state resource");
    return this.#transaction(() => {
      const authorityRow = this.#database
        .prepare(
          "SELECT * FROM principal_state_authority_v2 WHERE principal_key = ? AND resource = ?",
        )
        .get(this.#principalKey, resource) as
        | {
            authority_hmac: string;
            current_hash: string;
            key_id: string;
            mode: string;
            policy_version: string;
            resource: string;
            revision: number;
            source_sequence: number;
            updated_at: string;
          }
        | undefined;

      let currentRevision = 0;
      let sourceSequence = options.sourceSequence ?? 0;
      if (authorityRow) {
        this.#verifyPrincipalAuthorityHmac(authorityRow);
        currentRevision = authorityRow.revision;
        if (options.sourceSequence === undefined) {
          sourceSequence = authorityRow.source_sequence;
        }
      }

      if (options.expectedRevision !== undefined) {
        if (options.expectedRevision !== currentRevision) {
          throw new WorkspaceCatalogueIntegrityError(
            `Principal state revision conflict: expected ${options.expectedRevision}, got ${currentRevision}.`,
          );
        }
      }

      const nextRevision = currentRevision + 1;
      return this.#writePrincipalStateCurrentV2(
        resource,
        payload,
        nextRevision,
        sourceSequence,
      );
    });
  }

  public setPrincipalAuthorityMarker(params: {
    currentHash?: string;
    mode: "legacy_v1" | "current_v2";
    policyVersion?: string;
    resource: string;
    revision?: number;
    sourceSequence?: number;
  }): void {
    assertIdentifier(params.resource, "Principal state resource");
    const now = this.#now().toISOString();
    const policyVersion =
      params.policyVersion ?? PRINCIPAL_STATE_POLICY_VERSION;
    const sourceSequence = params.sourceSequence ?? 0;
    const revision = params.revision ?? 0;
    const currentHash = params.currentHash ?? "";
    const hmac = this.#computePrincipalAuthorityHmac(
      params.resource,
      params.mode,
      policyVersion,
      sourceSequence,
      revision,
      currentHash,
      now,
      this.#keyId,
    );
    this.#database
      .prepare(
        `INSERT INTO principal_state_authority_v2 (
          principal_key, resource, mode, policy_version, source_sequence, revision, current_hash, updated_at, key_id, authority_hmac
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(principal_key, resource) DO UPDATE SET
          mode=excluded.mode,
          policy_version=excluded.policy_version,
          source_sequence=excluded.source_sequence,
          revision=excluded.revision,
          current_hash=excluded.current_hash,
          updated_at=excluded.updated_at,
          key_id=excluded.key_id,
          authority_hmac=excluded.authority_hmac`,
      )
      .run(
        this.#principalKey,
        params.resource,
        params.mode,
        policyVersion,
        sourceSequence,
        revision,
        currentHash,
        now,
        this.#keyId,
        hmac,
      );
  }

  #writePrincipalStateCurrentV2<T>(
    resource: string,
    payload: T,
    revision: number,
    sourceSequence: number,
  ): { revision: number; updatedAt: string } {
    const now = this.#now().toISOString();
    const encrypted = this.#encrypt(
      payload,
      this.#aad("principal-state-v2", resource, revision),
    );

    this.#database
      .prepare(
        `INSERT INTO principal_state_current_v2 (
          principal_key, resource, revision, key_id, nonce, ciphertext, payload_hash, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(principal_key, resource) DO UPDATE SET
          revision=excluded.revision,
          key_id=excluded.key_id,
          nonce=excluded.nonce,
          ciphertext=excluded.ciphertext,
          payload_hash=excluded.payload_hash,
          updated_at=excluded.updated_at`,
      )
      .run(
        this.#principalKey,
        resource,
        revision,
        this.#keyId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.payloadHash,
        now,
        now,
      );

    const hmac = this.#computePrincipalAuthorityHmac(
      resource,
      "current_v2",
      PRINCIPAL_STATE_POLICY_VERSION,
      sourceSequence,
      revision,
      encrypted.payloadHash,
      now,
      this.#keyId,
    );

    this.#database
      .prepare(
        `INSERT INTO principal_state_authority_v2 (
          principal_key, resource, mode, policy_version, source_sequence, revision, current_hash, updated_at, key_id, authority_hmac
        ) VALUES (?, ?, 'current_v2', ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(principal_key, resource) DO UPDATE SET
          mode='current_v2',
          policy_version=excluded.policy_version,
          source_sequence=excluded.source_sequence,
          revision=excluded.revision,
          current_hash=excluded.current_hash,
          updated_at=excluded.updated_at,
          key_id=excluded.key_id,
          authority_hmac=excluded.authority_hmac`,
      )
      .run(
        this.#principalKey,
        resource,
        PRINCIPAL_STATE_POLICY_VERSION,
        sourceSequence,
        revision,
        encrypted.payloadHash,
        now,
        this.#keyId,
        hmac,
      );

    return { revision, updatedAt: now };
  }

  #computePrincipalAuthorityHmac(
    resource: string,
    mode: string,
    policyVersion: string,
    sourceSequence: number,
    revision: number,
    currentHash: string,
    updatedAt: string,
    keyId: string,
  ): string {
    return createHmac("sha256", this.#key)
      .update(
        `${SCHEMA_VERSION}:principal-authority:${this.#principalKey}:${resource}:${mode}:${policyVersion}:${sourceSequence}:${revision}:${currentHash}:${updatedAt}:${keyId}`,
        "utf8",
      )
      .digest("hex");
  }

  #verifyPrincipalAuthorityHmac(row: {
    authority_hmac: string;
    current_hash: string;
    key_id: string;
    mode: string;
    policy_version: string;
    resource: string;
    revision: number;
    source_sequence: number;
    updated_at: string;
  }): void {
    const expected = this.#computePrincipalAuthorityHmac(
      row.resource,
      row.mode,
      row.policy_version,
      row.source_sequence,
      row.revision,
      row.current_hash,
      row.updated_at,
      row.key_id,
    );
    const expectedBuf = Buffer.from(expected, "hex");
    const actualBuf = Buffer.from(row.authority_hmac, "hex");
    if (
      expectedBuf.byteLength !== actualBuf.byteLength ||
      !timingSafeEqual(expectedBuf, actualBuf)
    ) {
      throw new WorkspaceCatalogueIntegrityError(
        "Principal state authority HMAC verification failed.",
      );
    }
  }

  #workspaceMutation(
    request: WorkspaceMutationRequestV1,
    type: WorkspaceEventTypeV1,
    change: (
      catalogue: WorkspaceCatalogueV1,
      workspace: WorkspaceRecordV1,
      now: string,
    ) => { catalogue: WorkspaceCatalogueV1; workspace: WorkspaceRecordV1 },
    options: { requireActive?: boolean } = {},
  ): WorkspaceMutationResultV1 {
    assertWorkspaceMutationRequestV1(request);
    if (!request.workspaceId) throw new TypeError("Workspace id is required.");
    return this.#mutate(request, type, (catalogue, now) => {
      const workspace = catalogue.workspaces.find(
        (item) => item.id === request.workspaceId,
      );
      if (!workspace || !samePrincipal(workspace.owner, this.principal))
        throw new TypeError("Workspace is unavailable.");
      if (options.requireActive && workspace.status !== "active")
        throw new WorkspaceCatalogueConflictError("Workspace is archived.");
      return change(catalogue, workspace, now);
    });
  }

  #mutate(
    request: WorkspaceMutationRequestV1,
    type: WorkspaceEventTypeV1,
    change: (
      catalogue: WorkspaceCatalogueV1,
      now: string,
    ) => { catalogue: WorkspaceCatalogueV1; workspace: WorkspaceRecordV1 },
  ): WorkspaceMutationResultV1 {
    assertWorkspaceMutationRequestV1(request);
    return this.#transaction(() => {
      const requestHash = sha256(stableJson({ request, type }));
      const lookup = this.#derive("idempotency", request.idempotencyKey);
      const replay = this.#database
        .prepare(
          "SELECT revision, request_hash, event_hash, key_id, nonce, ciphertext, payload_hash FROM workspace_events WHERE principal_key = ? AND idempotency_lookup = ?",
        )
        .get(this.#principalKey, lookup) as
        | (EncryptedRow & {
            event_hash: string;
            request_hash: string;
            revision: number;
          })
        | undefined;
      if (replay) {
        if (replay.request_hash !== requestHash)
          throw new WorkspaceCatalogueConflictError(
            "Idempotency key was reused with a changed request.",
          );
        const catalogue = this.getCatalogue();
        const event = this.#decrypt<WorkspaceEventV1>(
          replay,
          this.#aad("event", this.#eventWorkspaceId(replay), replay.revision),
        );
        assertWorkspaceEventV1(event);
        const workspace = catalogue.workspaces.find(
          (item) => item.id === event.workspaceId,
        );
        if (!workspace)
          throw new WorkspaceCatalogueIntegrityError(
            "Idempotent workspace result is unavailable.",
          );
        return {
          catalogueRevision: catalogue.revision,
          workspace: summary(catalogue, workspace),
        };
      }
      const current = this.getCatalogue();
      if (request.expectedRevision !== current.revision)
        throw new WorkspaceCatalogueConflictError(
          "Workspace catalogue revision changed. Refresh and retry.",
        );
      const changed = change(current, this.#now().toISOString());
      const next =
        changed.catalogue.revision === current.revision
          ? { ...changed.catalogue, revision: current.revision + 1 }
          : changed.catalogue;
      const normalized =
        next.workspaces === current.workspaces
          ? { ...next, workspaces: current.workspaces }
          : next;
      assertWorkspaceCatalogueV1(normalized);
      this.#writeCatalogue(normalized);
      this.#appendEvent(
        normalized,
        type,
        changed.workspace.id,
        request,
        requestHash,
        lookup,
      );
      return {
        catalogueRevision: normalized.revision,
        workspace: summary(normalized, changed.workspace),
      };
    });
  }

  #appendEvent(
    catalogue: WorkspaceCatalogueV1,
    type: WorkspaceEventTypeV1,
    workspaceId: string,
    request: WorkspaceMutationRequestV1,
    suppliedHash?: string,
    suppliedLookup?: string,
  ): void {
    const previous = this.#database
      .prepare(
        "SELECT event_hash FROM workspace_events WHERE principal_key = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(this.#principalKey) as { event_hash: string } | undefined;
    const requestHash = suppliedHash ?? sha256(stableJson({ request, type }));
    const base = {
      id: `workspace_event_${randomUUID()}`,
      idempotencyKey: request.idempotencyKey,
      occurredAt: this.#now().toISOString(),
      ...(previous ? { previousHash: previous.event_hash } : {}),
      principal: this.principal,
      requestHash,
      revision: catalogue.revision,
      type,
      workspaceId,
    };
    const event: WorkspaceEventV1 = {
      ...base,
      eventHash: sha256(stableJson(base)),
    };
    assertWorkspaceEventV1(event);
    const encrypted = this.#encrypt(
      event,
      this.#aad("event", workspaceId, catalogue.revision),
    );
    this.#database
      .prepare(
        "INSERT INTO workspace_events (principal_key, revision, idempotency_lookup, request_hash, event_hash, key_id, nonce, ciphertext, payload_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        this.#principalKey,
        catalogue.revision,
        suppliedLookup ?? this.#derive("idempotency", request.idempotencyKey),
        requestHash,
        event.eventHash,
        this.#keyId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.payloadHash,
      );
  }

  #writeCatalogue(catalogue: WorkspaceCatalogueV1): void {
    const encrypted = this.#encrypt(
      catalogue,
      this.#aad("catalogue", "current", 1),
    );
    this.#database
      .prepare(
        "INSERT INTO workspace_catalogues (principal_key, revision, key_id, nonce, ciphertext, payload_hash, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(principal_key) DO UPDATE SET revision=excluded.revision, key_id=excluded.key_id, nonce=excluded.nonce, ciphertext=excluded.ciphertext, payload_hash=excluded.payload_hash, updated_at=excluded.updated_at",
      )
      .run(
        this.#principalKey,
        catalogue.revision,
        this.#keyId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.payloadHash,
        this.#now().toISOString(),
      );
  }

  #verifyEvents(expectedRevision: number): void {
    const rows = this.#database
      .prepare(
        "SELECT revision, workspace_events.* FROM workspace_events WHERE principal_key = ? ORDER BY revision",
      )
      .all(this.#principalKey) as Array<
      EncryptedRow & { event_hash: string; revision: number }
    >;
    if (rows.length !== expectedRevision)
      throw new WorkspaceCatalogueIntegrityError(
        "Workspace event chain length does not match catalogue revision.",
      );
    let previousHash: string | undefined;
    for (const row of rows) {
      const event = this.#decrypt<WorkspaceEventV1>(
        row,
        this.#aad("event", this.#eventWorkspaceId(row), row.revision),
      );
      assertWorkspaceEventV1(event);
      if (
        event.revision !== row.revision ||
        event.eventHash !== row.event_hash ||
        event.previousHash !== previousHash
      )
        throw new WorkspaceCatalogueIntegrityError(
          "Workspace event chain is invalid.",
        );
      const base = Object.fromEntries(
        Object.entries(event).filter(([key]) => key !== "eventHash"),
      );
      if (sha256(stableJson(base)) !== event.eventHash)
        throw new WorkspaceCatalogueIntegrityError(
          "Workspace event hash is invalid.",
        );
      previousHash = event.eventHash;
    }
  }

  #eventWorkspaceId(row: EncryptedRow & { revision: number }): string {
    // Event AAD needs the canonical workspace id. Try only catalogue-owned ids;
    // no caller material participates in decryption.
    const catalogueRow = this.#database
      .prepare(
        "SELECT key_id, nonce, ciphertext, payload_hash FROM workspace_catalogues WHERE principal_key = ?",
      )
      .get(this.#principalKey) as EncryptedRow;
    const catalogue = this.#decrypt<WorkspaceCatalogueV1>(
      catalogueRow,
      this.#aad("catalogue", "current", 1),
    );
    for (const workspace of catalogue.workspaces) {
      try {
        this.#decrypt(row, this.#aad("event", workspace.id, row.revision));
        return workspace.id;
      } catch {
        /* try the next catalogue-owned partition */
      }
    }
    throw new WorkspaceCatalogueIntegrityError(
      "Workspace event partition is invalid.",
    );
  }

  #transaction<T>(operation: () => T): T {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        this.#database.exec("ROLLBACK");
      } catch {
        /* fail closed */
      }
      throw error;
    }
  }

  #derive(label: string, value: string, profile = "catalogue"): string {
    return createHmac("sha256", this.#key)
      .update(`${SCHEMA_VERSION}:${profile}:${label}:${value}`, "utf8")
      .digest("hex");
  }

  #aad(kind: string, resource: string, sequence: number): Buffer {
    return Buffer.from(
      stableJson({
        kind,
        principal: this.principal,
        resource,
        schemaVersion: SCHEMA_VERSION,
        sequence,
      }),
      "utf8",
    );
  }

  #encrypt<T>(
    payload: T,
    aad: Buffer,
  ): { ciphertext: Buffer; nonce: Buffer; payloadHash: string } {
    const encoded = Buffer.from(stableJson(payload), "utf8");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([
      cipher.update(encoded),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return { ciphertext, nonce, payloadHash: sha256(encoded) };
  }

  #decrypt<T>(row: EncryptedRow, aad: Buffer): T {
    if (row.key_id !== this.#keyId)
      throw new WorkspaceCatalogueIntegrityError(
        "Workspace catalogue key is unavailable.",
      );
    try {
      const ciphertext = Buffer.from(row.ciphertext);
      const tag = ciphertext.subarray(ciphertext.length - 16);
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.#key,
        Buffer.from(row.nonce),
      );
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([
        decipher.update(ciphertext.subarray(0, -16)),
        decipher.final(),
      ]);
      if (sha256(plaintext) !== row.payload_hash)
        throw new Error("hash mismatch");
      return JSON.parse(plaintext.toString("utf8")) as T;
    } catch (error) {
      if (error instanceof WorkspaceCatalogueIntegrityError) throw error;
      throw new WorkspaceCatalogueIntegrityError(
        "Encrypted workspace catalogue data failed authentication.",
      );
    }
  }
}

function replaceWorkspace(
  catalogue: WorkspaceCatalogueV1,
  workspace: WorkspaceRecordV1,
): WorkspaceCatalogueV1 {
  return {
    ...catalogue,
    revision: catalogue.revision + 1,
    workspaces: catalogue.workspaces.map((item) =>
      item.id === workspace.id ? workspace : item,
    ),
  };
}

function summary(
  catalogue: WorkspaceCatalogueV1,
  workspace: WorkspaceRecordV1,
): WorkspaceSummaryV1 {
  return {
    id: workspace.id,
    name: workspace.name,
    revision: workspace.revision,
    selected: catalogue.activeSelection.workspaceId === workspace.id,
    status: workspace.status,
    updatedAt: workspace.updatedAt,
  };
}

function samePrincipal(
  left: PrincipalScopeV1,
  right: PrincipalScopeV1,
): boolean {
  return left.tenantId === right.tenantId && left.userId === right.userId;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
    throw new TypeError(`${label} is invalid.`);
}
