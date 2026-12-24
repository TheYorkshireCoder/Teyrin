import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { safeStorage } from "electron";
import type {
  CanonicalScopeV2,
  PrincipalScopeV1,
  WorkspaceCatalogueV1,
  WorkspaceMutationRequestV1,
  WorkspaceMutationResultV1,
  WorkspaceSummaryV1,
  ProjectMutationRequestV1,
  ProjectMutationResultV1,
  SafeProjectCatalogueV1,
} from "@teyrin/contracts" with { "resolution-mode": "import" };
import type { WorkspaceCatalogueRepository as WorkspaceCatalogueRepositoryType } from "@teyrin/workspace-catalogue" with {
  "resolution-mode": "import",
};
import type { ProjectCatalogueRepository as ProjectCatalogueRepositoryType } from "@teyrin/workspace-catalogue" with {
  "resolution-mode": "import",
};
import { writePrivateFile } from "./private-files.js";

const LOCAL_PRINCIPAL: PrincipalScopeV1 = {
  tenantId: "local_tenant",
  // Preserve the existing encrypted founder-alpha principal partition during
  // migration. This identifier is internal and never appears in product UI.
  userId: "founder",
};

export class DesktopWorkspaceRuntime {
  private constructor(
    readonly repository: WorkspaceCatalogueRepositoryType,
    private readonly createProjectRepository: (
      workspaceId: string,
    ) => ProjectCatalogueRepositoryType,
  ) {}

  public static async create(
    userDataDirectory: string,
  ): Promise<DesktopWorkspaceRuntime> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Secure storage is unavailable for workspaces.");
    }
    const secureDirectory = join(userDataDirectory, "secure");
    const { ProjectCatalogueRepository, WorkspaceCatalogueRepository } =
      await import("@teyrin/workspace-catalogue");
    const repository = new WorkspaceCatalogueRepository({
      databasePath: join(secureDirectory, "workspace-catalogue.sqlite"),
      keyProvider: await createKeyProvider(
        join(secureDirectory, "workspace-catalogue-key.enc"),
      ),
      principal: LOCAL_PRINCIPAL,
      profileId: "founder-alpha",
    });
    repository.initializeLegacy();
    return new DesktopWorkspaceRuntime(
      repository,
      (workspaceId) =>
        new ProjectCatalogueRepository(
          {
            load: <T>(resource: string) =>
              repository.readPrincipalState<T>(resource),
            save: <T>(resource: string, payload: T) =>
              repository.writePrincipalState(resource, payload),
          },
          workspaceId,
        ),
    );
  }

  public getCatalogue(): WorkspaceCatalogueV1 {
    return this.repository.getCatalogue();
  }

  public list(): readonly WorkspaceSummaryV1[] {
    return this.repository.list();
  }

  public safeCatalogue() {
    const catalogue = this.repository.getCatalogue();
    return {
      activeWorkspaceId: catalogue.activeSelection.workspaceId,
      revision: catalogue.revision,
      workspaceEpoch: catalogue.activeSelection.workspaceEpoch,
      workspaces: this.list(),
    };
  }

  public activeScope(): CanonicalScopeV2 {
    const catalogue = this.repository.getCatalogue();
    return {
      ...catalogue.principal,
      workspaceId: catalogue.activeSelection.workspaceId,
    };
  }

  public activeEpoch(): number {
    return this.repository.getCatalogue().activeSelection.workspaceEpoch;
  }

  public principalState() {
    return {
      load: <T>(resource: string) =>
        this.repository.readPrincipalState<T>(resource),
      loadResult: <T>(resource: string) =>
        this.repository.readPrincipalStateResult<T>(resource),
      save: <T>(resource: string, payload: T) =>
        this.repository.writePrincipalState(resource, payload),
    };
  }

  public projectCatalogue(): SafeProjectCatalogueV1 {
    return this.#projects().safeCatalogue();
  }

  public activeProjectId(): string | undefined {
    return this.#projects().getCatalogue().selectedProjectId;
  }

  public createProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().create(request);
  }

  public selectProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().select(request);
  }

  public selectProjectRoot(
    request: ProjectMutationRequestV1,
  ): SafeProjectCatalogueV1 {
    return this.#projects().selectRoot(request);
  }

  public renameProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().rename(request);
  }

  public moveProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().move(request);
  }

  public archiveProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().archive(request);
  }

  public restoreProject(
    request: ProjectMutationRequestV1,
  ): ProjectMutationResultV1 {
    return this.#projects().restore(request);
  }

  public create(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.repository.create(request);
  }

  public select(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.repository.select(request);
  }

  public rename(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.repository.rename(request);
  }

  public archive(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.repository.archive(request);
  }

  public restore(
    request: WorkspaceMutationRequestV1,
  ): WorkspaceMutationResultV1 {
    return this.repository.restore(request);
  }

  public close(): void {
    this.repository.close();
  }

  #projects(): ProjectCatalogueRepositoryType {
    return this.createProjectRepository(this.activeScope().workspaceId);
  }
}

async function createKeyProvider(path: string) {
  let key: Buffer;
  try {
    const encoded = safeStorage.decryptString(await readFile(path));
    key = encoded ? Buffer.from(encoded, "base64") : Buffer.alloc(0);
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    )) {
      throw error;
    }
    key = randomBytes(32);
    await mkdir(dirname(path), { recursive: true });
    await writePrivateFile(
      path,
      safeStorage.encryptString(key.toString("base64")),
    );
  }
  if (key.byteLength !== 32) {
    throw new Error("Stored workspace-catalogue key is invalid.");
  }
  return {
    getProfileKey: () => ({ key, keyId: "workspace-catalogue-v1" }),
  };
}
