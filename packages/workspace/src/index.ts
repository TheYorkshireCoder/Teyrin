import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";

import {
  FilesystemGrant,
  FilesystemGrantError,
} from "@teyrin/filesystem-grants";

import {
  assertLocalSourceImport,
  assertSourceQuery,
  type MicrosoftRootDescriptor,
  type MicrosoftSourceRecord,
  type LocalSourceImport,
  type PermissionSnapshot,
  type RetrievalResult,
  type SourceChunk,
  type SourceObject,
  type SourceQuery,
  type SourceRoot,
  type SourceVersion,
  type Workspace,
  type WorkspaceScope,
} from "@teyrin/contracts";

const CHUNK_SIZE = 900;

interface StoredRoot {
  readonly descriptor: SourceRoot;
  readonly localGrant?: FilesystemGrant;
}

export class WorkspaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

/** Local-first canonical workspace/source index. Paths never leave this store. */
export class WorkspaceSourceIndex {
  readonly #chunks = new Map<string, SourceChunk[]>();
  readonly #now: () => Date;
  readonly #roots = new Map<string, StoredRoot>();
  readonly #sources = new Map<string, SourceObject>();
  readonly #versions = new Map<string, SourceVersion>();
  readonly #workspaces = new Map<string, Workspace>();

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  createWorkspace(input: { name: string; scope: WorkspaceScope }): Workspace {
    assertScope(input.scope);
    if (!input.name.trim())
      throw new WorkspaceError("Workspace name is required.");
    const now = this.#now().toISOString();
    const workspace: Workspace = {
      createdAt: now,
      id: input.scope.workspaceId,
      name: input.name.trim(),
      scope: input.scope,
      updatedAt: now,
    };
    if (this.#workspaces.has(workspace.id)) {
      throw new WorkspaceError("Workspace already exists.");
    }
    this.#workspaces.set(workspace.id, workspace);
    return workspace;
  }

  listWorkspaces(
    scope: Omit<WorkspaceScope, "workspaceId">,
  ): readonly Workspace[] {
    assertIdentifier(scope.tenantId, "Tenant");
    assertIdentifier(scope.userId, "User");
    return [...this.#workspaces.values()].filter(
      (workspace) =>
        workspace.scope.tenantId === scope.tenantId &&
        workspace.scope.userId === scope.userId,
    );
  }

  async createLocalSourceRoot(
    scope: WorkspaceScope,
    input: { name: string; path: string },
  ): Promise<SourceRoot> {
    this.#requireWorkspace(scope);
    if (!input.name.trim())
      throw new WorkspaceError("Source root name is required.");
    if (!isAbsolute(input.path))
      throw new WorkspaceError("Local source root must be absolute.");
    const descriptor: SourceRoot = {
      id: `root_${randomUUID()}`,
      kind: "local",
      name: input.name.trim(),
      scope,
    };
    try {
      this.#roots.set(descriptor.id, {
        descriptor,
        localGrant: await FilesystemGrant.create(input.path),
      });
    } catch (error) {
      throw workspaceFilesystemError(error);
    }
    return descriptor;
  }

  createConnectorSourceRoot(input: MicrosoftRootDescriptor): SourceRoot {
    this.#requireWorkspace(input.scope);
    assertIdentifier(input.connectionId, "Connection");
    assertProviderIdentifier(input.providerObjectId, "Provider root");
    if (!input.name.trim())
      throw new WorkspaceError("Source root name is required.");
    const descriptor: SourceRoot = {
      connectionId: input.connectionId,
      ...(input.deepLink ? { deepLink: safeDeepLink(input.deepLink) } : {}),
      id: `root_ms_${digest(`${input.connectionId}:${input.kind}:${input.providerObjectId}`).slice(0, 24)}`,
      kind: input.kind,
      name: input.name.trim(),
      providerObjectId: input.providerObjectId,
      scope: input.scope,
    };
    this.#roots.set(descriptor.id, { descriptor });
    return descriptor;
  }

  upsertConnectorText(
    scope: WorkspaceScope,
    record: MicrosoftSourceRecord,
  ): SourceObject {
    this.#requireWorkspace(scope);
    const root = [...this.#roots.values()].find(
      (candidate) =>
        sameScope(candidate.descriptor.scope, scope) &&
        candidate.descriptor.connectionId === record.connectionId &&
        candidate.descriptor.providerObjectId === record.rootProviderObjectId,
    );
    if (!root || root.descriptor.kind === "local") {
      throw new WorkspaceError(
        "Connector source root is not available in this scope.",
      );
    }
    if (
      record.permissionSnapshot.connectionId !== record.connectionId ||
      !record.permissionSnapshot.allowedUserIds.includes(scope.userId)
    ) {
      throw new WorkspaceError(
        "Connector permission snapshot does not authorise this user.",
      );
    }
    assertProviderIdentifier(record.providerObjectId, "Provider source");
    const sourceId = `src_ms_${digest(`${record.connectionId}:${record.providerObjectId}`).slice(0, 24)}`;
    const versionId = `ver_ms_${digest(`${sourceId}:${record.version}:${record.checksum}`).slice(0, 24)}`;
    const revoked =
      Boolean(record.deletedAt) ||
      record.permissionSnapshot.status === "revoked";
    const source: SourceObject = {
      checksum: record.checksum,
      classification: record.classification,
      connectionId: record.connectionId,
      ...(record.createdAt ? { createdAt: record.createdAt } : {}),
      ...(record.deepLink ? { deepLink: safeDeepLink(record.deepLink) } : {}),
      ...(record.deletedAt ? { deletedAt: record.deletedAt } : {}),
      ...(record.etag ? { etag: record.etag } : {}),
      extractionStatus: revoked ? "pending" : "extracted",
      id: sourceId,
      mimeType: record.mimeType,
      ...(record.modifiedAt ? { modifiedAt: record.modifiedAt } : {}),
      permissionSnapshot: {
        ...record.permissionSnapshot,
        status: revoked ? "revoked" : "active",
      },
      provider: "microsoft",
      providerObjectId: record.providerObjectId,
      ...(record.providerParentId
        ? { providerParentId: record.providerParentId }
        : {}),
      ...(record.receivedAt ? { receivedAt: record.receivedAt } : {}),
      relativePath: normaliseRelativePath(record.relativePath),
      rootId: root.descriptor.id,
      scope,
      sourceType: record.sourceType,
      ...(record.structuredContent !== undefined
        ? { structuredContent: record.structuredContent }
        : {}),
      title: record.title.trim() || "Untitled Microsoft source",
      versionId,
    };
    this.#sources.set(sourceId, source);
    this.#versions.set(versionId, {
      checksum: record.checksum,
      ...(record.etag ? { etag: record.etag } : {}),
      extractedAt: this.#now().toISOString(),
      id: versionId,
      ...(record.modifiedAt ? { modifiedAt: record.modifiedAt } : {}),
      providerVersion: record.version,
      sourceId,
    });
    if (revoked) this.#chunks.delete(sourceId);
    else this.#chunks.set(sourceId, chunkSource(source, record.content));
    return source;
  }

  tombstoneConnectorSource(
    scope: WorkspaceScope,
    input: {
      connectionId: string;
      deletedAt: string;
      providerObjectId: string;
    },
  ): SourceObject | undefined {
    this.#requireWorkspace(scope);
    const sourceId = `src_ms_${digest(`${input.connectionId}:${input.providerObjectId}`).slice(0, 24)}`;
    const source = this.#sources.get(sourceId);
    if (!source) return undefined;
    if (
      !sameScope(source.scope, scope) ||
      source.connectionId !== input.connectionId ||
      source.providerObjectId !== input.providerObjectId
    ) {
      throw new WorkspaceError(
        "Connector source is not available in this scope.",
      );
    }
    const tombstone: SourceObject = {
      ...source,
      deletedAt: input.deletedAt,
      extractionStatus: "pending",
      permissionSnapshot: {
        ...source.permissionSnapshot,
        capturedAt: this.#now().toISOString(),
        status: "revoked",
      },
    };
    this.#sources.set(sourceId, tombstone);
    this.#chunks.delete(sourceId);
    return tombstone;
  }

  async importLocalText(input: LocalSourceImport): Promise<SourceObject> {
    assertLocalSourceImport(input);
    this.#requireWorkspace(input.scope);
    const root = this.#requireRoot(input.rootId, input.scope);
    if (!root.localGrant) {
      throw new WorkspaceError("Source root is not a local filesystem grant.");
    }
    let content: string;
    try {
      content = await root.localGrant.readText(input.relativePath);
    } catch (error) {
      throw workspaceFilesystemError(error);
    }
    const checksum = createHash("sha256").update(content).digest("hex");
    const sourceId = `src_${randomUUID()}`;
    const versionId = `ver_${randomUUID()}`;
    const permissionSnapshot: PermissionSnapshot = {
      allowedUserIds: [input.scope.userId],
      capturedAt: this.#now().toISOString(),
      status: "active",
    };
    const source: SourceObject = {
      checksum,
      classification: "internal",
      extractionStatus: "extracted",
      id: sourceId,
      mimeType: "text/plain",
      permissionSnapshot,
      relativePath: normaliseRelativePath(input.relativePath),
      rootId: input.rootId,
      scope: input.scope,
      sourceType: "local_file",
      title: titleFromPath(input.relativePath),
      versionId,
    };
    const version: SourceVersion = {
      checksum,
      extractedAt: this.#now().toISOString(),
      id: versionId,
      sourceId,
    };
    this.#sources.set(sourceId, source);
    this.#versions.set(versionId, version);
    this.#chunks.set(sourceId, chunkSource(source, content));
    return source;
  }

  revokeSource(scope: WorkspaceScope, sourceId: string): void {
    const source = this.#requireSource(sourceId, scope);
    this.#sources.set(sourceId, {
      ...source,
      permissionSnapshot: {
        ...source.permissionSnapshot,
        capturedAt: this.#now().toISOString(),
        status: "revoked",
      },
    });
  }

  getSource(scope: WorkspaceScope, sourceId: string): SourceObject {
    return this.#requireSource(sourceId, scope);
  }

  search(input: SourceQuery): readonly RetrievalResult[] {
    assertSourceQuery(input);
    this.#requireWorkspace(input.scope);
    const queryTerms = terms(input.query);
    const candidates = [...this.#sources.values()].filter((source) => {
      return (
        sameScope(source.scope, input.scope) &&
        source.extractionStatus === "extracted" &&
        source.permissionSnapshot.status === "active" &&
        source.permissionSnapshot.allowedUserIds.includes(input.scope.userId)
      );
    });
    return candidates
      .flatMap((source) =>
        (this.#chunks.get(source.id) ?? []).map((chunk) => {
          const lexicalScore = lexicalScoreFor(queryTerms, chunk.content);
          const vectorScore = deterministicVectorScore(
            queryTerms,
            chunk.content,
          );
          return {
            classification: source.classification,
            chunk,
            citation: {
              classification: source.classification,
              checksum: source.checksum,
              ...(source.deepLink ? { deepLink: source.deepLink } : {}),
              locator: citationLocator(source, chunk),
              permissionCapturedAt: source.permissionSnapshot.capturedAt,
              ...(source.permissionSnapshot.lineage
                ? { permissionLineage: source.permissionSnapshot.lineage }
                : {}),
              permissionStatus: source.permissionSnapshot.status,
              sourceId: source.id,
              title: source.title,
              versionId: source.versionId,
            },
            lexicalScore,
            score: lexicalScore * 0.7 + vectorScore * 0.3,
            vectorScore,
          };
        }),
      )
      .filter((result) => result.score > 0)
      .sort(
        (left, right) =>
          right.score - left.score ||
          left.chunk.id.localeCompare(right.chunk.id),
      )
      .slice(0, input.limit);
  }

  #requireWorkspace(scope: WorkspaceScope): Workspace {
    const workspace = this.#workspaces.get(scope.workspaceId);
    if (!workspace || !sameScope(workspace.scope, scope)) {
      throw new WorkspaceError("Workspace is not available in this scope.");
    }
    return workspace;
  }

  #requireRoot(rootId: string, scope: WorkspaceScope): StoredRoot {
    const root = this.#roots.get(rootId);
    if (!root || !sameScope(root.descriptor.scope, scope)) {
      throw new WorkspaceError("Source root is not available in this scope.");
    }
    return root;
  }

  #requireSource(sourceId: string, scope: WorkspaceScope): SourceObject {
    const source = this.#sources.get(sourceId);
    if (!source || !sameScope(source.scope, scope)) {
      throw new WorkspaceError("Source is not available in this scope.");
    }
    return source;
  }
}

function chunkSource(source: SourceObject, content: string): SourceChunk[] {
  const chunks: SourceChunk[] = [];
  for (
    let startOffset = 0;
    startOffset < content.length;
    startOffset += CHUNK_SIZE
  ) {
    const endOffset = Math.min(content.length, startOffset + CHUNK_SIZE);
    chunks.push({
      classification: source.classification,
      content: content.slice(startOffset, endOffset),
      endOffset,
      id: `chk_${randomUUID()}`,
      sourceId: source.id,
      startOffset,
      versionId: source.versionId,
    });
  }
  return chunks;
}

function deterministicVectorScore(
  queryTerms: readonly string[],
  content: string,
): number {
  const contentTerms = new Set(terms(content));
  if (!queryTerms.length || !contentTerms.size) return 0;
  const overlap = queryTerms.filter((term) => contentTerms.has(term)).length;
  return overlap / Math.sqrt(queryTerms.length * contentTerms.size);
}

function lexicalScoreFor(
  queryTerms: readonly string[],
  content: string,
): number {
  if (!queryTerms.length) return 0;
  const normalised = content.toLowerCase();
  return (
    queryTerms.filter((term) => normalised.includes(term)).length /
    queryTerms.length
  );
}

function terms(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])];
}

function normaliseRelativePath(value: string): string {
  return value.split(/[\\/]+/).join("/");
}

function safeDeepLink(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:")
    throw new WorkspaceError("Source deep link must use HTTPS.");
  return url.toString();
}

function citationLocator(source: SourceObject, chunk: SourceChunk): string {
  const scheme = source.provider === "microsoft" ? "microsoft" : "local";
  return `${scheme}://${source.rootId}/${source.relativePath}#${chunk.startOffset}-${chunk.endOffset}`;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertProviderIdentifier(value: string, label: string): void {
  if (!value || value.length > 2_048 || hasControlCharacters(value)) {
    throw new WorkspaceError(`${label} is invalid.`);
  }
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => character.charCodeAt(0) < 32);
}

function titleFromPath(value: string): string {
  return normaliseRelativePath(value).split("/").at(-1) ?? "Untitled source";
}

function workspaceFilesystemError(error: unknown): WorkspaceError {
  if (error instanceof FilesystemGrantError) {
    return new WorkspaceError(error.message);
  }
  return new WorkspaceError("Local filesystem grant could not be verified.");
}

function assertScope(scope: WorkspaceScope): void {
  assertIdentifier(scope.tenantId, "Tenant");
  assertIdentifier(scope.userId, "User");
  assertIdentifier(scope.workspaceId, "Workspace");
}

function assertIdentifier(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) {
    throw new WorkspaceError(`${label} must be a safe identifier.`);
  }
}

function sameScope(left: WorkspaceScope, right: WorkspaceScope): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.userId === right.userId &&
    left.workspaceId === right.workspaceId
  );
}
