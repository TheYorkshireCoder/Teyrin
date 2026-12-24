import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  RELEASE_PROFILE_V1_CONTRACT_VERSION,
  assertReleaseProfileV1,
  type ReleaseProfileV1,
} from "./release-profile-v1.js";
import {
  RELEASE_RUN_V1_CONTRACT_VERSION,
  assertReleaseRunV1,
  releaseIdempotencyKey,
  type CreateReleaseRunInputV1,
  type ReleaseRunV1,
} from "./release-run-v1.js";
import { assertIdentifier } from "./validation.js";
import {
  assertRegulatoryAnswersV1,
  type RegulatoryAnswersV1,
} from "./release-metadata-v1.js";
import {
  BUILD_OPERATION_V1_CONTRACT_VERSION,
  assertBuildOperationV1,
  updateBuildOperation,
  type BuildOperationV1,
} from "./build-operation-v1.js";

/*
 * Plain-JSON stores for release profiles and runs. Neither holds a secret:
 * profiles reference credential keys, runs hold stage history. Every record is
 * re-validated on read, so a hand-edited or truncated file fails closed with an
 * actionable message instead of silently dropping a release.
 */

interface Envelope<T> {
  readonly records: readonly T[];
  readonly updatedAt: string;
  readonly version: 1;
}

abstract class JsonListStore<T> {
  readonly #directory: string;
  readonly #fileName: string;
  readonly #label: string;
  readonly #now: () => Date;

  protected constructor(
    directory: string,
    fileName: string,
    label: string,
    now: () => Date,
  ) {
    this.#directory = directory;
    this.#fileName = fileName;
    this.#label = label;
    this.#now = now;
  }

  protected read(fileName = this.#fileName): readonly T[] {
    const path = join(this.#directory, fileName);
    if (!existsSync(path)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new TypeError(
        `${this.#label} data could not be read. The file was left untouched so it can be recovered: ${path}`,
      );
    }
    const envelope = parsed as Partial<Envelope<unknown>>;
    if (
      envelope === null ||
      typeof envelope !== "object" ||
      envelope.version !== 1 ||
      !Array.isArray(envelope.records) ||
      typeof envelope.updatedAt !== "string"
    ) {
      throw new TypeError(
        `${this.#label} data has an unsupported format and was left untouched: ${path}`,
      );
    }
    return envelope.records.map((record) => this.validate(record));
  }

  protected write(records: readonly T[], fileName = this.#fileName): void {
    mkdirSync(this.#directory, { recursive: true, mode: 0o700 });
    const target = join(this.#directory, fileName);
    const temporary = `${target}.${randomUUID()}.tmp`;
    const envelope: Envelope<T> = {
      records,
      updatedAt: this.#now().toISOString(),
      version: 1,
    };
    try {
      writeFileSync(temporary, JSON.stringify(envelope), { mode: 0o600 });
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  protected abstract validate(value: unknown): T;
}

export class ReleaseProfileStore extends JsonListStore<ReleaseProfileV1> {
  public constructor(directory: string, now: () => Date = () => new Date()) {
    super(directory, "release-profiles.v1.json", "Release profile", now);
  }

  public list(): readonly ReleaseProfileV1[] {
    return this.read();
  }

  public get(profileId: string): ReleaseProfileV1 | undefined {
    const id = assertIdentifier(profileId, "Release profile id");
    return this.list().find((profile) => profile.profileId === id);
  }

  public save(profile: ReleaseProfileV1): ReleaseProfileV1 {
    assertReleaseProfileV1(profile);
    const existing = this.list();
    const duplicate = existing.find(
      (candidate) =>
        candidate.profileId === profile.profileId &&
        candidate.projectId !== profile.projectId,
    );
    if (duplicate) {
      throw new TypeError(
        `Release profile ${profile.profileId} belongs to another project.`,
      );
    }
    const index = existing.findIndex(
      (candidate) => candidate.profileId === profile.profileId,
    );
    let persisted = profile;
    if (index !== -1) {
      const current = existing[index]!;
      if (profile.revision < current.revision) {
        throw new TypeError(
          `Release profile ${profile.profileId} revision ${profile.revision} is stale (current revision is ${current.revision}).`,
        );
      }
      // Always bump profile revision server-side on updates so callers cannot
      // alter profile fields while keeping an already-approved revision number.
      const changed =
        JSON.stringify({ ...current, revision: 0, updatedAt: "" }) !==
        JSON.stringify({ ...profile, revision: 0, updatedAt: "" });
      if (changed) {
        persisted = {
          ...profile,
          revision: Math.max(current.revision + 1, profile.revision),
          updatedAt: profile.updatedAt || current.updatedAt,
        };
        assertReleaseProfileV1(persisted);
      }
    }
    const next =
      index === -1
        ? [...existing, persisted]
        : existing.map((candidate, position) =>
            position === index ? persisted : candidate,
          );
    this.write(next);
    return persisted;
  }

  public remove(profileId: string): boolean {
    const id = assertIdentifier(profileId, "Release profile id");
    const existing = this.list();
    const next = existing.filter((profile) => profile.profileId !== id);
    if (next.length === existing.length) return false;
    this.write(next);
    return true;
  }

  protected validate(value: unknown): ReleaseProfileV1 {
    assertReleaseProfileV1(value);
    if (value.contractVersion !== RELEASE_PROFILE_V1_CONTRACT_VERSION) {
      throw new TypeError("Release profile contract is unsupported.");
    }
    return value;
  }
}

export class ReleaseRunStore extends JsonListStore<ReleaseRunV1> {
  public constructor(directory: string, now: () => Date = () => new Date()) {
    super(directory, "release-runs.v1.json", "Release run", now);
  }

  public list(): readonly ReleaseRunV1[] {
    return this.read();
  }

  public get(runId: string): ReleaseRunV1 | undefined {
    const id = assertIdentifier(runId, "Release run id");
    return this.list().find((run) => run.runId === id);
  }

  /**
   * Creates a run unless an unchanged run for the same project, version,
   * commit and destination already exists. This is what stops a retry or a
   * reconnected phone from creating a second submission.
   */
  public create(input: CreateReleaseRunInputV1): ReleaseRunV1 {
    const existing = this.list();
    const key = releaseIdempotencyKey(input);
    const duplicate = existing.find(
      (run) =>
        run.idempotencyKey === key &&
        run.stage !== "cancelled" &&
        run.stage !== "failed",
    );
    if (duplicate) return duplicate;
    const run = {
      ...input,
    };
    const record = {
      attempt: 1,
      ...(run.buildId ? { buildId: run.buildId } : {}),
      buildNumber: run.buildNumber,
      commitSha: run.commitSha,
      contractVersion: RELEASE_RUN_V1_CONTRACT_VERSION,
      createdAt: run.createdAt,
      destinationId: run.destinationId,
      history: [
        {
          at: run.createdAt,
          evidence: {
            detail: "Release run created. Nothing has been sent to a store yet.",
            source: "local" as const,
          },
          stage: "created" as const,
        },
      ],
      idempotencyKey: key,
      platform: run.platform,
      profileId: run.profileId,
      projectId: run.projectId,
      runId: run.runId,
      stage: "created" as const,
      ...(run.track ? { track: run.track } : {}),
      updatedAt: run.createdAt,
      version: run.version,
    } satisfies ReleaseRunV1;
    assertReleaseRunV1(record);
    this.write([...existing, record]);
    return record;
  }

  public save(run: ReleaseRunV1): ReleaseRunV1 {
    const existing = this.list();
    const index = existing.findIndex((candidate) => candidate.runId === run.runId);
    if (index === -1) {
      throw new TypeError(`Release run ${run.runId} does not exist.`);
    }
    assertReleaseRunV1(run);
    this.write(
      existing.map((candidate, position) =>
        position === index ? run : candidate,
      ),
    );
    return run;
  }

  public remove(runId: string): boolean {
    const id = assertIdentifier(runId, "Release run id");
    const existing = this.list();
    const next = existing.filter((run) => run.runId !== id);
    if (next.length === existing.length) return false;
    this.write(next);
    return true;
  }

  protected validate(value: unknown): ReleaseRunV1 {
    assertReleaseRunV1(value);
    if (value.contractVersion !== RELEASE_RUN_V1_CONTRACT_VERSION) {
      throw new TypeError("Release run contract is unsupported.");
    }
    return value;
  }
}


export class BuildOperationStore extends JsonListStore<BuildOperationV1> {
  public constructor(directory: string, now: () => Date = () => new Date()) {
    super(directory, "build-operations.v1.json", "Build operation", now);
  }

  public list(): readonly BuildOperationV1[] {
    return this.read();
  }

  public get(operationId: string): BuildOperationV1 | undefined {
    const id = assertIdentifier(operationId, "Build operation id");
    return this.list().find((operation) => operation.operationId === id);
  }

  public create(operation: BuildOperationV1): BuildOperationV1 {
    assertBuildOperationV1(operation);
    const existing = this.list();
    if (existing.some((candidate) => candidate.operationId === operation.operationId)) {
      throw new TypeError(`Build operation ${operation.operationId} already exists.`);
    }
    this.write([...existing, operation]);
    return operation;
  }

  public save(operation: BuildOperationV1): BuildOperationV1 {
    assertBuildOperationV1(operation);
    const existing = this.list();
    const index = existing.findIndex(
      (candidate) => candidate.operationId === operation.operationId,
    );
    if (index === -1) {
      throw new TypeError(`Build operation ${operation.operationId} does not exist.`);
    }
    this.write(
      existing.map((candidate, position) =>
        position === index ? operation : candidate,
      ),
    );
    return operation;
  }

  public remove(operationId: string): boolean {
    const id = assertIdentifier(operationId, "Build operation id");
    const existing = this.list();
    const next = existing.filter((operation) => operation.operationId !== id);
    if (next.length === existing.length) return false;
    this.write(next);
    return true;
  }

  /** Marks builds from a previous process honestly after a restart. */
  public recoverInterrupted(at: string): readonly BuildOperationV1[] {
    const existing = this.list();
    let changed = false;
    const next = existing.map((operation) => {
      if (
        operation.status === "queued" ||
        operation.status === "running" ||
        operation.status === "cancelling"
      ) {
        changed = true;
        if (operation.environment !== "local") {
          if (operation.remoteBuildId) {
            return updateBuildOperation(operation, {
              detail:
                "Reconnecting to the remote build after a restart. Its budget reservation remains held.",
              stage: "queued",
              status: "reconnecting",
              updatedAt: at,
            });
          }
          return updateBuildOperation(operation, {
            costAccountingState: "pending_reconciliation",
            detail:
              "Teyrin restarted before the remote build id was confirmed. Reconcile with the provider before starting another paid build; its budget reservation remains held.",
            stage: "verifying",
            status: "awaiting_reconciliation",
            updatedAt: at,
          });
        }
        return updateBuildOperation(operation, {
          detail:
            "The local build was interrupted when Teyrin restarted. Run it again.",
          error: "Build interrupted by an application restart.",
          finishedAt: at,
          stage: "failed",
          status: "interrupted",
          updatedAt: at,
        });
      }
      return operation;
    });
    if (changed) this.write(next);
    return next;
  }

  protected validate(value: unknown): BuildOperationV1 {
    assertBuildOperationV1(value);
    if (value.contractVersion !== BUILD_OPERATION_V1_CONTRACT_VERSION) {
      throw new TypeError("Build operation contract is unsupported.");
    }
    return value;
  }
}


export class RegulatoryAnswersStore extends JsonListStore<RegulatoryAnswersV1> {
  public constructor(directory: string, now: () => Date = () => new Date()) {
    super(directory, "regulatory-answers.v1.json", "Regulatory answers", now);
  }

  public list(): readonly RegulatoryAnswersV1[] {
    return this.read();
  }

  public get(projectId: string): RegulatoryAnswersV1 | undefined {
    const id = assertIdentifier(projectId, "Regulatory project id");
    return this.list().find((answers) => answers.projectId === id);
  }

  public save(answers: RegulatoryAnswersV1): RegulatoryAnswersV1 {
    assertRegulatoryAnswersV1(answers);
    const existing = this.list();
    const index = existing.findIndex(
      (candidate) => candidate.projectId === answers.projectId,
    );
    this.write(
      index === -1
        ? [...existing, answers]
        : existing.map((candidate, position) =>
            position === index ? answers : candidate,
          ),
    );
    return answers;
  }

  protected validate(value: unknown): RegulatoryAnswersV1 {
    assertRegulatoryAnswersV1(value);
    return value;
  }
}
