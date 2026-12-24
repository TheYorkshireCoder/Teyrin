import { createHash } from "node:crypto";

import type { BuildArtifactV1 } from "./build-artifact-v1.js";
import {
  assertReleaseManifestV1,
  releaseManifestDigest,
  releaseManifestsMatch,
  type ReleaseApprovalScopeV1,
  type ReleaseManifestV1,
} from "./release-manifest-v1.js";
import {
  applyReleaseEvent,
  describeReleaseStatus,
  releaseStageEvent,
  retryReleaseRun,
  type ReleaseEvidenceSourceV1,
  type ReleaseRunV1,
  type ReleaseStageV1,
} from "./release-run-v1.js";
import type { ReleaseRunStore } from "./stores.js";
import { assertIdentifier, assertSha256, assertTimestamp, assertText } from "./validation.js";

/*
 * Coordinates a release run across approval, upload and store status polling.
 *
 * The coordinator holds no credentials and performs no network calls: the
 * desktop runtime supplies a store port. Its job is to make the honest state
 * machine impossible to bypass:
 *
 *   - nothing leaves the machine without an approval whose digest matches the
 *     exact run, build, artifact and destination the owner was shown;
 *   - an upload records "uploaded" from the store's response, never "submitted"
 *     or "published";
 *   - only a store poll can report review and production states.
 */

export interface ReleaseApprovalV1 {
  readonly approvalId: string;
  readonly approvedAt: string;
  /** SHA-256 binding the owner's approval to the exact release. */
  readonly digest: string;
  readonly purpose: ReleaseApprovalScopeV1;
  readonly runId: string;
}

export interface ReleaseUploadOutcomeV1 {
  readonly detail: string;
  /** "store" when the store's API confirmed the upload itself. */
  readonly source?: "local" | "store";
  readonly storeStatus?: string;
  readonly storeSubmissionId?: string;
}

export interface ReleaseStorePollV1 {
  readonly detail: string;
  readonly stage: ReleaseStageV1;
  readonly storeStatus: string;
}

export interface ReleaseCoordinatorOptionsV1 {
  readonly now?: () => Date;
  readonly runs: ReleaseRunStore;
}

export class ReleaseCoordinator {
  readonly #now: () => Date;
  readonly #runs: ReleaseRunStore;

  public constructor(options: ReleaseCoordinatorOptionsV1) {
    this.#now = options.now ?? (() => new Date());
    this.#runs = options.runs;
  }

  /**
   * The digest shown on the approval card and re-checked before the upload.
   * It covers the identity of the release, not just its name, so approving
   * Teyrin 2.1.0 cannot ever run Guard 2.1.0's upload.
   */
  public approvalDigest(input: {
    readonly artifact?: Pick<BuildArtifactV1, "sha256" | "sizeBytes">;
    readonly manifest?: ReleaseManifestV1;
    readonly purpose?: "publish" | "upload";
    readonly run?: ReleaseRunV1;
  }): string {
    if (input.manifest) {
      return releaseManifestDigest(
        input.manifest,
        input.purpose ?? input.manifest.approvalScope,
      );
    }
    if (!input.artifact || !input.run) {
      throw new TypeError("An approval digest needs a release manifest.");
    }
    if (!input.artifact.sha256) {
      throw new TypeError("A release upload requires a checksummed artifact.");
    }
    assertSha256(input.artifact.sha256, "Release artifact checksum");
    return createHash("sha256")
      .update(
        [
          input.run.runId,
          input.run.projectId,
          input.run.profileId,
          input.run.destinationId,
          input.run.platform,
          input.run.version,
          input.run.buildNumber,
          input.run.commitSha,
          input.artifact.sha256,
          String(input.artifact.sizeBytes),
          input.purpose ?? "upload",
        ].join("\u0000"),
      )
      .digest("hex");
  }

  /** Records a finished, checksummed build against a new release run. */
  public recordBuild(
    runId: string,
    build: { readonly buildId: string; readonly detail: string },
  ): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage !== "created") {
      throw new TypeError("A build can only be attached to a newly created release.");
    }
    assertIdentifier(build.buildId, "Build id");
    assertText(build.detail, "Build detail", 2_000);
    return this.#runs.save({
      ...applyReleaseEvent(
        run,
        releaseStageEvent("built", {
          at: this.#now().toISOString(),
          detail: build.detail,
          source: "local",
        }),
      ),
      buildId: build.buildId,
    });
  }

  /** Marks an uploaded build ready for the owner's submission decision. */
  public recordReadyForSubmission(
    runId: string,
    detail: string,
  ): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage !== "uploaded") {
      throw new TypeError("Only an uploaded release can become ready for submission.");
    }
    assertText(detail, "Release submission readiness detail", 2_000);
    return this.#runs.save(
      applyReleaseEvent(
        run,
        releaseStageEvent("ready_for_submission", {
          at: this.#now().toISOString(),
          detail,
          source: "local",
        }),
      ),
    );
  }

  /** Records independent local verification, never a store fact. */
  public recordVerification(
    runId: string,
    verification: { readonly detail: string; readonly passed: boolean },
  ): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage !== "built") {
      throw new TypeError("Only a built release can be verified.");
    }
    assertText(verification.detail, "Verification detail", 2_000);
    if (!verification.passed) {
      return this.#runs.save(
        applyReleaseEvent(
          run,
          releaseStageEvent("failed", {
            at: this.#now().toISOString(),
            detail: verification.detail,
            source: "local",
          }),
        ),
      );
    }
    return this.#runs.save(
      applyReleaseEvent(
        run,
        releaseStageEvent("verified", {
          at: this.#now().toISOString(),
          detail: verification.detail,
          source: "local",
        }),
      ),
    );
  }

  /** Prepares the approval step; still sends nothing. Idempotent. */
  public requestApproval(runId: string): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage === "awaiting_owner_approval") return run;
    if (run.stage !== "verified") {
      throw new TypeError(
        `Only a verified release can request approval; this run is ${run.stage}.`,
      );
    }
    const next = applyReleaseEvent(
      run,
      releaseStageEvent("awaiting_owner_approval", {
        at: this.#now().toISOString(),
        detail:
          "Waiting for your approval. Review the project, version, commit, artifact checksum, track and release notes before anything is sent to the store.",
        source: "local",
      }),
    );
    return this.#runs.save(next);
  }

  /**
   * Validates the owner's approval against the live release, then allows the
   * upload stage to begin. A mismatched digest fails closed.
   */
  /**
   * Validates a manifest against the run, refuses a changed or replayed
   * approval, and records the digest exactly once.
   */
  public consumeApproval(input: {
    readonly approvalId: string;
    readonly at: string;
    readonly digest: string;
    readonly manifest: ReleaseManifestV1;
    readonly purpose: ReleaseApprovalScopeV1;
    readonly runId: string;
  }): ReleaseRunV1 {
    assertTimestamp(input.at, "Release approval time");
    assertIdentifier(input.approvalId, "Release approval id");
    assertSha256(input.digest, "Release approval digest");
    assertReleaseManifestV1(input.manifest);
    if (input.manifest.approvalScope !== input.purpose) {
      throw new TypeError(
        "The approval manifest is for a different release operation.",
      );
    }
    const run = this.#require(input.runId);
    if (!run.manifest || !releaseManifestsMatch(run.manifest, input.manifest)) {
      throw new TypeError(
        "The release manifest changed after it was prepared. Review the current release and approve it again.",
      );
    }
    const expected = releaseManifestDigest(input.manifest, input.purpose);
    if (input.digest !== expected) {
      throw new TypeError(
        "The approval does not match the release currently prepared. Prepare the release again and review it.",
      );
    }
    if (run.usedApprovalDigests?.includes(input.digest)) {
      throw new TypeError(
        "This approval has already been used. Prepare a fresh approval for another operation.",
      );
    }
    return this.#runs.save({
      ...run,
      usedApprovalDigests: [...(run.usedApprovalDigests ?? []), input.digest],
      updatedAt: input.at,
    });
  }

  public approve(input: {
    readonly approvalId: string;
    readonly at: string;
    readonly digest: string;
    readonly expectedDigest: string;
    readonly manifest?: ReleaseManifestV1;
    readonly runId: string;
  }): ReleaseRunV1 {
    assertTimestamp(input.at, "Release approval time");
    assertIdentifier(input.approvalId, "Release approval id");
    assertSha256(input.digest, "Release approval digest");
    if (input.digest !== input.expectedDigest) {
      throw new TypeError(
        "The approval does not match the build or release currently prepared. Prepare the release again and review it.",
      );
    }
    let run = this.#require(input.runId);
    if (run.stage !== "awaiting_owner_approval") {
      throw new TypeError(
        `Only a release waiting for approval can be approved; this run is ${run.stage}.`,
      );
    }
    if (input.manifest) {
      run = this.consumeApproval({
        approvalId: input.approvalId,
        at: input.at,
        digest: input.digest,
        manifest: input.manifest,
        purpose: "upload",
        runId: input.runId,
      });
    } else if (run.usedApprovalDigests?.includes(input.digest)) {
      throw new TypeError("This approval has already been used.");
    } else {
      run = this.#runs.save({
        ...run,
        usedApprovalDigests: [...(run.usedApprovalDigests ?? []), input.digest],
      });
    }
    const next = applyReleaseEvent(
      run,
      releaseStageEvent("uploading", {
        at: input.at,
        detail: `Approved (${input.approvalId}). Uploading the exact artifact that was shown.`,
        source: "local",
      }),
    );
    return this.#runs.save(next);
  }

  /**
   * Records the store's upload response. The caller must have performed the
   * upload itself; an outcome can never say "submitted" or "published".
   */
  public recordUpload(runId: string, outcome: ReleaseUploadOutcomeV1): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage !== "uploading") {
      throw new TypeError("An upload can only be recorded while uploading.");
    }
    assertText(outcome.detail, "Upload detail", 2_000);
    if (outcome.storeSubmissionId !== undefined) {
      assertText(outcome.storeSubmissionId, "Store submission id", 200);
    }
    const next = applyReleaseEvent(
      run,
      releaseStageEvent("uploaded", {
        at: this.#now().toISOString(),
        detail: outcome.detail,
        source: outcome.source ?? "store",
        ...(outcome.storeStatus ? { storeStatus: outcome.storeStatus } : {}),
      }),
    );
    return this.#runs.save({
      ...next,
      ...(outcome.storeSubmissionId
        ? { storeSubmissionId: outcome.storeSubmissionId }
        : {}),
    });
  }

  /**
   * Applies a store poll verbatim. Only the store's own words can move a run
   * into review, approval, rejection or production.
   */
  public recordStoreStatus(runId: string, poll: ReleaseStorePollV1): ReleaseRunV1 {
    const run = this.#require(runId);
    assertText(poll.detail, "Store status detail", 2_000);
    assertText(poll.storeStatus, "Store status", 100);
    const source: ReleaseEvidenceSourceV1 = "store";
    const next = applyReleaseEvent(
      run,
      releaseStageEvent(poll.stage, {
        at: this.#now().toISOString(),
        detail: poll.detail,
        source,
        storeStatus: poll.storeStatus,
      }),
    );
    return this.#runs.save(next);
  }

  public recordFailure(runId: string, detail: string): ReleaseRunV1 {
    const run = this.#require(runId);
    assertText(detail, "Release failure detail", 2_000);
    if (run.stage === "published" || run.stage === "cancelled") {
      throw new TypeError("A finished release cannot fail.");
    }
    return this.#runs.save(
      applyReleaseEvent(
        run,
        releaseStageEvent("failed", {
          at: this.#now().toISOString(),
          detail,
          source: "local",
        }),
      ),
    );
  }

  public cancel(runId: string): ReleaseRunV1 {
    const run = this.#require(runId);
    if (run.stage === "published") {
      throw new TypeError("A published release cannot be cancelled locally; use the store's controls.");
    }
    return this.#runs.save(
      applyReleaseEvent(
        run,
        releaseStageEvent("cancelled", {
          at: this.#now().toISOString(),
          detail: "Cancelled by the owner. Nothing further will be sent to the store.",
          source: "local",
        }),
      ),
    );
  }

  /** Prepares a retry with the same idempotency key, so no duplicate submission. */
  public retry(runId: string): ReleaseRunV1 {
    const run = this.#require(runId);
    if (!["failed", "rejected"].includes(run.stage)) {
      throw new TypeError("Only a failed or rejected release can be retried.");
    }
    return this.#runs.save(retryReleaseRun(run, this.#now().toISOString()));
  }

  public describe(runId: string): string {
    return describeReleaseStatus(this.#require(runId).stage);
  }

  #require(runId: string): ReleaseRunV1 {
    const id = assertIdentifier(runId, "Release run id");
    const run = this.#runs.get(id);
    if (!run) throw new TypeError(`Release run ${id} does not exist.`);
    return run;
  }
}
