import { createSign } from "node:crypto";

import { assertIdentifier, assertText, assertTimestamp } from "./validation.js";

/*
 * Store adapters.
 *
 * These are thin, bounded clients for the official mechanisms: Google Play's
 * Android Publisher API and App Store Connect's API, plus command builders for
 * the project's existing EAS Submit / Fastlane lanes. Authentication material
 * is handed in by the caller for one call and never stored or logged here.
 *
 * Uploading a binary, submitting it for review and publishing are separate API
 * calls, and none of these helpers reports more than the store returned.
 */

const GOOGLE_PLAY_BASE = "https://androidpublisher.googleapis.com";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const APP_STORE_CONNECT_BASE = "https://api.appstoreconnect.apple.com";
const REQUEST_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 1_048_576;

export interface ServiceAccountV1 {
  readonly clientEmail: string;
  readonly privateKeyPem: string;
}

export interface GooglePlayClientOptionsV1 {
  readonly accessToken: () => Promise<string>;
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
}

export interface GooglePlayEditV1 {
  readonly editId: string;
  readonly packageName: string;
}

export interface GooglePlayUploadV1 {
  readonly versionCode: number;
}

export type GooglePlayReleaseStatusV1 =
  | "completed"
  | "draft"
  | "halted"
  | "inProgress";

export interface GooglePlayTrackReleaseV1 {
  readonly countryTargeting?: Record<string, unknown>;
  readonly inAppUpdatePriority?: number;
  readonly name?: string;
  readonly raw?: Readonly<Record<string, unknown>>;
  readonly releaseNotes?: readonly {
    readonly language: string;
    readonly text: string;
  }[];
  readonly status: string;
  readonly userFraction?: number;
  readonly versionCodes: readonly string[];
}

export interface GooglePlayTrackV1 {
  readonly releases: readonly GooglePlayTrackReleaseV1[];
  readonly track: string;
}

export type AppStoreProcessingStateV1 =
  | "FAILED"
  | "INVALID"
  | "PROCESSING"
  | "VALID";

export interface AppStoreBuildV1 {
  readonly id: string;
  readonly marketingVersion?: string;
  readonly platform?: string;
  readonly processingState: AppStoreProcessingStateV1;
  readonly uploadedDate?: string;
  readonly version: string;
}

export interface AppStoreVersionV1 {
  readonly attachedBuildId?: string;
  readonly id: string;
  readonly platform?: string;
  readonly state: string;
  readonly versionString: string;
}

export interface AppStoreConnectClientOptionsV1 {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
  readonly token: () => Promise<string>;
}

export interface ReleaseCommandV1 {
  readonly command: string;
  readonly credentialReferences: readonly string[];
  readonly requiresNetwork: true;
  readonly store: "app_store_connect" | "eas" | "fastlane" | "google_play";
}

/* ------------------------------------------------------------------------- */
/* Google Play                                                               */
/* ------------------------------------------------------------------------- */

/** Signs a Google service-account assertion and exchanges it for a token. */
export async function createGooglePlayAccessToken(input: {
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => Date;
  readonly scope?: string;
  readonly serviceAccount: ServiceAccountV1;
}): Promise<{ readonly accessToken: string; readonly expiresAt: string }> {
  const now = input.now ?? (() => new Date());
  const issuedAt = Math.floor(now().getTime() / 1_000);
  const claims = {
    aud: GOOGLE_TOKEN_URL,
    exp: issuedAt + 3_600,
    iat: issuedAt,
    iss: input.serviceAccount.clientEmail,
    scope:
      input.scope ??
      "https://www.googleapis.com/auth/androidpublisher",
  };
  const header = { alg: "RS256", typ: "JWT" };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  let signature: string;
  try {
    const signer = createSign("RSA-SHA256");
    signer.update(unsigned);
    signature = signer
      .sign(input.serviceAccount.privateKeyPem)
      .toString("base64url");
  } catch {
    throw new TypeError(
      "The Google Play service-account private key could not sign the request. Check the key in Settings.",
    );
  }
  const response = await request(
    input.fetchImplementation ?? fetch,
    GOOGLE_TOKEN_URL,
    {
      body: new URLSearchParams({
        assertion: `${unsigned}.${signature}`,
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    },
    undefined,
    "Google Play sign-in",
  );
  const body = (await readJson(response)) as Record<string, unknown>;
  const accessToken = body["access_token"];
  if (typeof accessToken !== "string" || accessToken.length < 16) {
    throw new Error("Google Play did not return an access token.");
  }
  const expiresIn = Number(body["expires_in"] ?? 3_600);
  return {
    accessToken,
    expiresAt: new Date(
      now().getTime() + (Number.isFinite(expiresIn) ? expiresIn : 3_600) * 1_000,
    ).toISOString(),
  };
}

export class GooglePlayClient {
  readonly #accessToken: () => Promise<string>;
  readonly #fetch: typeof fetch;

  public constructor(options: GooglePlayClientOptionsV1) {
    this.#accessToken = options.accessToken;
    this.#fetch = options.fetchImplementation ?? fetch;
  }

  public async createEdit(packageName: string): Promise<GooglePlayEditV1> {
    const pkg = playPackageName(packageName);
    const response = await this.#call(
      "POST",
      `/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits`,
      {},
    );
    const body = (await readJson(response)) as Record<string, unknown>;
    const editId = body["id"];
    if (typeof editId !== "string" || editId.length === 0) {
      throw new Error("Google Play did not return an edit id.");
    }
    return { editId, packageName: pkg };
  }

  /** Uploads an Android App Bundle; this does not submit or publish it. */
  public async uploadBundle(
    edit: GooglePlayEditV1,
    bundle: Uint8Array | Blob,
  ): Promise<GooglePlayUploadV1> {
    if (bundle instanceof Blob) {
      if (bundle.size === 0) throw new TypeError("The Android bundle is empty.");
    } else if (bundle.byteLength === 0) {
      throw new TypeError("The Android bundle is empty.");
    }
    const response = await this.#call(
      "POST",
      `/upload/androidpublisher/v3/applications/${encodeURIComponent(edit.packageName)}/edits/${encodeURIComponent(edit.editId)}/bundles?uploadType=media`,
      {
        body: bundle instanceof Blob ? bundle : new Uint8Array(bundle),
        // A Blob carries its own size, so fetch can stream it without buffering.
        headers: { "content-type": "application/octet-stream" },
      },
    );
    const body = (await readJson(response)) as Record<string, unknown>;
    const versionCode = Number(body["versionCode"]);
    if (!Number.isSafeInteger(versionCode) || versionCode < 1) {
      throw new Error("Google Play did not return a version code.");
    }
    return { versionCode };
  }

  /**
   * Assigns the uploaded version to a track. "completed" publishes to that
   * track; a staged rollout uses inProgress with a user fraction.
   */
  public async assignTrack(input: {
    readonly edit: GooglePlayEditV1;
    readonly releaseName?: string;
    readonly releaseNotes?: readonly {
      readonly language: string;
      readonly text: string;
    }[];
    readonly status: GooglePlayReleaseStatusV1;
    readonly track: string;
    readonly userFraction?: number;
    readonly versionCode: number;
  }): Promise<void> {
    const track = playTrack(input.track);
    if (input.status === "inProgress") {
      const fraction = input.userFraction;
      if (
        fraction === undefined ||
        !(fraction > 0 && fraction < 1)
      ) {
        throw new TypeError(
          "A staged rollout needs a user fraction between 0 and 1.",
        );
      }
    }
    const existing = await this.#readTrackInEdit(input.edit, track);
    const preserved = existing.releases
      .filter(
        (release) => !release.versionCodes.includes(String(input.versionCode)),
      )
      .map((release) => {
        if (release.raw) return { ...release.raw };
        return {
          ...(release.countryTargeting
            ? { countryTargeting: release.countryTargeting }
            : {}),
          ...(release.inAppUpdatePriority !== undefined
            ? { inAppUpdatePriority: release.inAppUpdatePriority }
            : {}),
          ...(release.name ? { name: release.name } : {}),
          ...(release.releaseNotes
            ? { releaseNotes: release.releaseNotes }
            : {}),
          status: release.status,
          ...(release.userFraction !== undefined
            ? { userFraction: release.userFraction }
            : {}),
          versionCodes: [...release.versionCodes],
        };
      });
    await this.#call(
      "PUT",
      `/androidpublisher/v3/applications/${encodeURIComponent(input.edit.packageName)}/edits/${encodeURIComponent(input.edit.editId)}/tracks/${encodeURIComponent(track)}`,
      {
        body: JSON.stringify({
          track,
          releases: [
            ...preserved,
            {
              ...(input.releaseName ? { name: input.releaseName } : {}),
              ...(input.releaseNotes && input.releaseNotes.length > 0
                ? { releaseNotes: input.releaseNotes }
                : {}),
              status: input.status,
              ...(input.status === "inProgress"
                ? { userFraction: input.userFraction }
                : {}),
              versionCodes: [String(input.versionCode)],
            },
          ],
        }),
        headers: { "content-type": "application/json" },
      },
    );
  }

  public async commitEdit(edit: GooglePlayEditV1): Promise<void> {
    await this.#call(
      "POST",
      `/androidpublisher/v3/applications/${encodeURIComponent(edit.packageName)}/edits/${encodeURIComponent(edit.editId)}:commit`,
      { body: JSON.stringify({}), headers: { "content-type": "application/json" } },
    );
  }

  public async deleteEdit(edit: GooglePlayEditV1): Promise<void> {
    await this.#call(
      "DELETE",
      `/androidpublisher/v3/applications/${encodeURIComponent(edit.packageName)}/edits/${encodeURIComponent(edit.editId)}`,
    ).catch(() => undefined);
  }

  async #readTrackInEdit(
    edit: GooglePlayEditV1,
    track: string,
  ): Promise<GooglePlayTrackV1> {
    try {
      const response = await this.#call(
        "GET",
        `/androidpublisher/v3/applications/${encodeURIComponent(edit.packageName)}/edits/${encodeURIComponent(edit.editId)}/tracks/${encodeURIComponent(track)}`,
      );
      const body = (await readJson(response)) as Record<string, unknown>;
      return parseTrack(body, track);
    } catch (error) {
      // Only a 404 proves the track does not exist yet; transient 5xx/429 or
      // network errors MUST fail closed so we never wipe live releases.
      if (error instanceof StoreHttpError && error.status === 404) {
        return { releases: [], track };
      }
      throw error;
    }
  }

  /** Read-only: Play Store listings for the app, per locale. */
  public async listListings(packageName: string): Promise<
    readonly {
      readonly fullDescription?: string;
      readonly language: string;
      readonly shortDescription?: string;
      readonly title: string;
    }[]
  > {
    const pkg = playPackageName(packageName);
    const edit = await this.createEdit(pkg);
    try {
      const response = await this.#call(
        "GET",
        `/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(edit.editId)}/listings`,
      );
      const body = (await readJson(response)) as Record<string, unknown>;
      const listings = Array.isArray(body["listings"]) ? body["listings"] : [];
      return listings.map((entry) => {
        const record = (entry ?? {}) as Record<string, unknown>;
        return {
          ...(typeof record["fullDescription"] === "string"
            ? { fullDescription: record["fullDescription"] }
            : {}),
          language: String(record["language"] ?? ""),
          ...(typeof record["shortDescription"] === "string"
            ? { shortDescription: record["shortDescription"] }
            : {}),
          title: String(record["title"] ?? ""),
        };
      });
    } finally {
      await this.#call(
        "DELETE",
        `/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(edit.editId)}`,
      ).catch(() => undefined);
    }
  }

  /** Updates one locale's listing inside an existing edit. */
  public async updateListing(input: {
    readonly edit: GooglePlayEditV1;
    readonly fullDescription?: string;
    readonly language: string;
    readonly shortDescription?: string;
    readonly title: string;
  }): Promise<void> {
    await this.#call(
      "PUT",
      `/androidpublisher/v3/applications/${encodeURIComponent(input.edit.packageName)}/edits/${encodeURIComponent(input.edit.editId)}/listings/${encodeURIComponent(input.language)}`,
      {
        body: JSON.stringify({
          ...(input.fullDescription
            ? { fullDescription: input.fullDescription }
            : {}),
          language: input.language,
          ...(input.shortDescription
            ? { shortDescription: input.shortDescription }
            : {}),
          title: input.title,
        }),
        headers: { "content-type": "application/json" },
      },
    );
  }

  /**
   * Read-only: the store's own release state for one track. Google Play reads
   * tracks inside an edit, so this opens a short-lived edit and deletes it.
   */
  public async getTrack(
    packageName: string,
    track: string,
  ): Promise<GooglePlayTrackV1> {
    const pkg = playPackageName(packageName);
    const trackName = playTrack(track);
    const edit = await this.createEdit(pkg);
    try {
      const response = await this.#call(
        "GET",
        `/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(edit.editId)}/tracks/${encodeURIComponent(trackName)}`,
      );
      const body = (await readJson(response)) as Record<string, unknown>;
      return parseTrack(body, trackName);
    } finally {
      await this.#call(
        "DELETE",
        `/androidpublisher/v3/applications/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(edit.editId)}`,
      ).catch(() => undefined);
    }
  }

  async #call(
    method: "DELETE" | "GET" | "POST" | "PUT",
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    const token = await this.#accessToken();
    return request(
      this.#fetch,
      `${GOOGLE_PLAY_BASE}${path}`,
      {
        ...(init ?? {}),
        headers: {
          ...((init?.headers as Record<string, string> | undefined) ?? {}),
          authorization: `Bearer ${token}`,
        },
        method,
      },
      undefined,
      "Google Play",
      token,
    );
  }
}

/* ------------------------------------------------------------------------- */
/* App Store Connect                                                         */
/* ------------------------------------------------------------------------- */

export function createAppStoreConnectJwt(input: {
  readonly expirySeconds?: number;
  readonly issuerId: string;
  readonly keyId: string;
  readonly now?: () => Date;
  readonly privateKeyPem: string;
}): string {
  assertText(input.issuerId, "App Store Connect issuer id", 200);
  assertText(input.keyId, "App Store Connect key id", 64);
  const now = input.now ?? (() => new Date());
  const issuedAt = Math.floor(now().getTime() / 1_000);
  const header = { alg: "ES256", kid: input.keyId, typ: "JWT" };
  const claims = {
    aud: "appstoreconnect-v1",
    exp: issuedAt + (input.expirySeconds ?? 1_200),
    iat: issuedAt,
    iss: input.issuerId,
  };
  const unsigned = `${base64Url(JSON.stringify(header))}.${base64Url(JSON.stringify(claims))}`;
  let signature: string;
  try {
    const signer = createSign("SHA256");
    signer.update(unsigned);
    signature = signer
      .sign({ dsaEncoding: "ieee-p1363", key: input.privateKeyPem })
      .toString("base64url");
  } catch {
    throw new TypeError(
      "The App Store Connect API key could not sign the request. Check the key in Settings.",
    );
  }
  return `${unsigned}.${signature}`;
}

export class AppStoreConnectClient {
  readonly #fetch: typeof fetch;
  readonly #token: () => Promise<string>;

  public constructor(options: AppStoreConnectClientOptionsV1) {
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#token = options.token;
  }

  /** Read-only: builds Apple is processing or has accepted for the app. */
  public async listBuilds(appId: string): Promise<readonly AppStoreBuildV1[]> {
    const id = appleIdentifier(appId, "App Store app id");
    const response = await this.#call(
      `/v1/builds?filter%5Bapp%5D=${encodeURIComponent(id)}&include=preReleaseVersion&limit=50`,
    );
    const body = (await readJson(response)) as {
      data?: unknown;
      included?: unknown;
    };
    if (!Array.isArray(body.data)) return [];
    const preReleaseById = new Map<
      string,
      { readonly platform?: string; readonly version?: string }
    >();
    if (Array.isArray(body.included)) {
      for (const inc of body.included) {
        if (typeof inc !== "object" || inc === null) continue;
        const rec = inc as Record<string, unknown>;
        if (rec["type"] !== "preReleaseVersions" || typeof rec["id"] !== "string") {
          continue;
        }
        const attrs = (rec["attributes"] ?? {}) as Record<string, unknown>;
        preReleaseById.set(rec["id"], {
          ...(typeof attrs["platform"] === "string"
            ? { platform: attrs["platform"] }
            : {}),
          ...(typeof attrs["version"] === "string"
            ? { version: attrs["version"] }
            : {}),
        });
      }
    }
    return body.data.map((entry) => {
      if (typeof entry !== "object" || entry === null) {
        throw new Error("App Store Connect returned an invalid build.");
      }
      const record = entry as Record<string, unknown>;
      const attributes = (record["attributes"] ?? {}) as Record<string, unknown>;
      const relationships = (record["relationships"] ?? {}) as Record<
        string,
        unknown
      >;
      const preRel = (
        (relationships["preReleaseVersion"] as Record<string, unknown> | undefined)?.[
          "data"
        ] as Record<string, unknown> | undefined
      )?.["id"];
      const preInfo =
        typeof preRel === "string" ? preReleaseById.get(preRel) : undefined;
      const marketingVersion =
        preInfo?.version ??
        (typeof attributes["marketingVersion"] === "string"
          ? attributes["marketingVersion"]
          : undefined);
      const platform =
        preInfo?.platform ??
        (typeof attributes["platform"] === "string"
          ? attributes["platform"]
          : undefined);
      return {
        id: String(record["id"] ?? ""),
        ...(marketingVersion ? { marketingVersion } : {}),
        ...(platform ? { platform } : {}),
        processingState: appleProcessingState(attributes["processingState"]),
        ...(typeof attributes["uploadedDate"] === "string"
          ? { uploadedDate: attributes["uploadedDate"] }
          : {}),
        version: String(attributes["version"] ?? ""),
      };
    });
  }

  public async getBuild(buildId: string): Promise<AppStoreBuildV1> {
    const id = appleIdentifier(buildId, "App Store build id");
    const response = await this.#call(`/v1/builds/${encodeURIComponent(id)}`);
    const body = (await readJson(response)) as { data?: Record<string, unknown> };
    const record = body.data ?? {};
    const attributes = (record["attributes"] ?? {}) as Record<string, unknown>;
    return {
      id: String(record["id"] ?? id),
      ...(typeof attributes["marketingVersion"] === "string"
        ? { marketingVersion: attributes["marketingVersion"] }
        : {}),
      ...(typeof attributes["platform"] === "string"
        ? { platform: attributes["platform"] }
        : {}),
      processingState: appleProcessingState(attributes["processingState"]),
      ...(typeof attributes["uploadedDate"] === "string"
        ? { uploadedDate: attributes["uploadedDate"] }
        : {}),
      version: String(attributes["version"] ?? ""),
    };
  }

  /** Read-only: the app's store versions and their review/publish state. */
  public async listVersions(appId: string): Promise<readonly AppStoreVersionV1[]> {
    const id = appleIdentifier(appId, "App Store app id");
    const response = await this.#call(
      `/v1/apps/${encodeURIComponent(id)}/appStoreVersions?include=build&limit=50`,
    );
    const body = (await readJson(response)) as { data?: unknown };
    if (!Array.isArray(body.data)) return [];
    return body.data.map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      const attributes = (record["attributes"] ?? {}) as Record<string, unknown>;
      const relationships = (record["relationships"] ?? {}) as Record<
        string,
        unknown
      >;
      const buildData = (
        relationships["build"] as Record<string, unknown> | undefined
      )?.["data"] as Record<string, unknown> | undefined;
      const attachedBuildId =
        typeof buildData?.["id"] === "string" ? buildData["id"] : undefined;
      return {
        ...(attachedBuildId ? { attachedBuildId } : {}),
        id: String(record["id"] ?? ""),
        ...(typeof attributes["platform"] === "string"
          ? { platform: attributes["platform"] }
          : {}),
        state: String(attributes["appStoreState"] ?? "UNKNOWN"),
        versionString: String(attributes["versionString"] ?? ""),
      };
    });
  }

  /** Explicitly attaches an approved processed build to an App Store version. */
  public async attachBuildToVersion(
    versionId: string,
    buildId: string,
  ): Promise<void> {
    const vId = appleIdentifier(versionId, "App Store version id");
    const bId = appleIdentifier(buildId, "App Store build id");
    await this.#call(
      `/v1/appStoreVersions/${encodeURIComponent(vId)}/relationships/build`,
      {
        body: JSON.stringify({
          data: { id: bId, type: "builds" },
        }),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      },
    );
  }

  /**
   * Submits the current App Store version for review. This does not publish it:
   * approval and release are separate store events reported by `listVersions`.
   */
  public async submitVersionForReview(
    appId: string,
    exactVersionId: string,
    expectedVersionString: string,
    expectedBuildId?: string,
  ): Promise<{ readonly submissionId: string; readonly versionString: string }> {
    const versions = await this.listVersions(appId);
    const candidate = versions.find(
      (version) =>
        version.id === exactVersionId &&
        version.versionString === expectedVersionString,
    );
    if (!candidate) {
      throw new TypeError(
        `App Store Connect does not have the approved version ${expectedVersionString} (${exactVersionId}). It will not submit a different version.`,
      );
    }
    if (
      expectedBuildId &&
      candidate.attachedBuildId &&
      candidate.attachedBuildId !== expectedBuildId
    ) {
      throw new TypeError(
        `App Store Connect version ${expectedVersionString} is attached to build ${candidate.attachedBuildId}, not the approved build ${expectedBuildId}.`,
      );
    }
    if (
      candidate.state !== "PREPARE_FOR_SUBMISSION" &&
      candidate.state !== "READY_FOR_REVIEW"
    ) {
      throw new TypeError(
        `The approved version ${expectedVersionString} is ${candidate.state}, not ready for submission.`,
      );
    }
    const response = await this.#call("/v1/appStoreVersionSubmissions", {
      body: JSON.stringify({
        data: {
          relationships: {
            appStoreVersion: {
              data: { id: candidate.id, type: "appStoreVersions" },
            },
          },
          type: "appStoreVersionSubmissions",
        },
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    const body = (await readJson(response)) as { data?: Record<string, unknown> };
    const submissionId = String(body.data?.["id"] ?? "");
    if (!submissionId) {
      throw new Error("App Store Connect did not return a submission id.");
    }
    return { submissionId, versionString: candidate.versionString };
  }

  /** Finds the exact processed build by its build number (and optional marketing version/platform). */
  public async findBuildByNumber(
    appId: string,
    buildNumber: string,
    options?: { readonly marketingVersion?: string; readonly platform?: string },
  ): Promise<AppStoreBuildV1 | undefined> {
    const builds = await this.listBuilds(appId);
    const expectedPlatform = options?.platform?.toUpperCase();
    return builds.find((build) => {
      if (build.version !== buildNumber) return false;
      if (
        options?.marketingVersion &&
        build.marketingVersion &&
        build.marketingVersion !== options.marketingVersion
      ) {
        return false;
      }
      if (
        expectedPlatform &&
        build.platform &&
        build.platform.toUpperCase() !== expectedPlatform
      ) {
        return false;
      }
      return true;
    });
  }

  /** Finds the exact App Store version by marketing version string (and optional platform). */
  public async findVersionByMarketingVersion(
    appId: string,
    versionString: string,
    options?: { readonly platform?: string },
  ): Promise<AppStoreVersionV1 | undefined> {
    const versions = await this.listVersions(appId);
    const expectedPlatform = options?.platform?.toUpperCase();
    return versions.find((version) => {
      if (version.versionString !== versionString) return false;
      if (
        expectedPlatform &&
        version.platform &&
        version.platform.toUpperCase() !== expectedPlatform
      ) {
        return false;
      }
      return true;
    });
  }

  /** Read-only: App Store localisations for one version. */
  public async listLocalizations(versionId: string): Promise<
    readonly {
      readonly description?: string;
      readonly id: string;
      readonly keywords?: string;
      readonly locale: string;
      readonly releaseNotes?: string;
      readonly supportUrl?: string;
    }[]
  > {
    const id = appleIdentifier(versionId, "App Store version id");
    const response = await this.#call(
      `/v1/appStoreVersions/${encodeURIComponent(id)}/appStoreVersionLocalizations`,
    );
    const body = (await readJson(response)) as { data?: unknown };
    if (!Array.isArray(body.data)) return [];
    return body.data.map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      const attributes = (record["attributes"] ?? {}) as Record<string, unknown>;
      return {
        ...(typeof attributes["description"] === "string"
          ? { description: attributes["description"] }
          : {}),
        id: String(record["id"] ?? ""),
        ...(typeof attributes["keywords"] === "string"
          ? { keywords: attributes["keywords"] }
          : {}),
        locale: String(attributes["locale"] ?? ""),
        ...(typeof attributes["releaseNotes"] === "string"
          ? { releaseNotes: attributes["releaseNotes"] }
          : {}),
        ...(typeof attributes["supportUrl"] === "string"
          ? { supportUrl: attributes["supportUrl"] }
          : {}),
      };
    });
  }

  /** Updates one App Store localisation (metadata proposal application). */
  public async updateLocalization(
    localizationId: string,
    fields: {
      readonly description?: string;
      readonly keywords?: string;
      readonly releaseNotes?: string;
      readonly supportUrl?: string;
    },
  ): Promise<void> {
    const id = appleIdentifier(localizationId, "App Store localisation id");
    await this.#call(
      `/v1/appStoreVersionLocalizations/${encodeURIComponent(id)}`,
      {
        body: JSON.stringify({
          data: {
            attributes: {
              ...(fields.description !== undefined
                ? { description: fields.description }
                : {}),
              ...(fields.keywords !== undefined
                ? { keywords: fields.keywords }
                : {}),
              ...(fields.releaseNotes !== undefined
                ? { releaseNotes: fields.releaseNotes }
                : {}),
              ...(fields.supportUrl !== undefined
                ? { supportUrl: fields.supportUrl }
                : {}),
            },
            id,
            type: "appStoreVersionLocalizations",
          },
        }),
        headers: { "content-type": "application/json" },
        method: "PATCH",
      },
    );
  }

  /** Adds a processed build to a TestFlight beta group. */
  public async addBuildToBetaGroup(
    buildId: string,
    groupId: string,
  ): Promise<void> {
    const build = appleIdentifier(buildId, "App Store build id");
    const group = appleIdentifier(groupId, "TestFlight group id");
    await this.#call(
      `/v1/betaGroups/${encodeURIComponent(group)}/relationships/builds`,
      {
        body: JSON.stringify({
          data: [{ id: build, type: "builds" }],
        }),
        headers: { "content-type": "application/json" },
        method: "POST",
      },
    );
  }

  async #call(path: string, init?: RequestInit): Promise<Response> {
    const token = await this.#token();
    return request(
      this.#fetch,
      `${APP_STORE_CONNECT_BASE}${path}`,
      {
        ...(init ?? {}),
        headers: {
          ...((init?.headers as Record<string, string> | undefined) ?? {}),
          authorization: `Bearer ${token}`,
        },
      },
      undefined,
      "App Store Connect",
      token,
    );
  }
}

/* ------------------------------------------------------------------------- */
/* Command builders for the project's existing release tooling               */
/* ------------------------------------------------------------------------- */

export function easSubmitCommand(input: {
  readonly platform: "android" | "ios";
  readonly profile?: string;
  readonly path?: string;
  readonly track?: string;
}): ReleaseCommandV1 {
  const parts = [
    "eas submit",
    `--platform ${input.platform}`,
    "--non-interactive",
    ...(input.path ? [`--path ${shellQuote(input.path)}`] : []),
    ...(input.profile ? [`--profile ${shellQuote(input.profile)}`] : []),
  ];
  if (input.platform === "android" && input.track) {
    parts.push(`--track ${shellQuote(input.track)}`);
  }
  return {
    command: parts.join(" "),
    credentialReferences: ["eas"],
    requiresNetwork: true,
    store: "eas",
  };
}

export function appleAltoolUploadCommand(input: {
  readonly apiIssuer: string;
  readonly apiKeyId: string;
  readonly path: string;
  readonly type?: "ios";
}): ReleaseCommandV1 {
  const issuer = shellQuote(input.apiIssuer);
  const keyId = shellQuote(input.apiKeyId);
  return {
    command: `xcrun altool --upload-app --type ${input.type ?? "ios"} --file ${shellQuote(input.path)} --apiKey ${keyId} --apiIssuer ${issuer}`,
    credentialReferences: ["app_store_connect"],
    requiresNetwork: true,
    store: "app_store_connect",
  };
}

export function fastlaneCommand(input: {
  readonly lane: string;
  readonly platform: "android" | "ios";
}): ReleaseCommandV1 {
  const lane = input.lane.trim();
  if (!/^[A-Za-z0-9_:]{1,120}$/u.test(lane)) {
    throw new TypeError(
      "The Fastlane lane name may only contain letters, digits, underscores and colons.",
    );
  }
  return {
    command: `bundle exec fastlane ${input.platform} ${lane}`,
    credentialReferences: ["fastlane"],
    requiresNetwork: true,
    store: "fastlane",
  };
}

export function appStoreUploadGuidance(): string {
  return "Uploading an iOS build needs Xcode's Transporter/altool on macOS, or the project's EAS Submit / Fastlane lane. Teyrin will prepare and verify the archive, then run the project's own upload command after your approval; it will not fake an upload.";
}

/* ------------------------------------------------------------------------- */
/* Internal                                                                  */
/* ------------------------------------------------------------------------- */

class StoreHttpError extends Error {
  public readonly status: number;

  public constructor(message: string, status: number) {
    super(message);
    this.name = "StoreHttpError";
    this.status = status;
  }
}

async function request(
  fetchImplementation: typeof fetch,
  url: string,
  init: RequestInit,
  signal: AbortSignal | undefined,
  label: string,
  secret?: string,
): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetchImplementation(url, {
      ...init,
      redirect: "manual",
      signal: combined,
    });
  } catch {
    throw new Error(
      signal?.aborted
        ? "The store request was cancelled."
        : `${label} could not be reached or timed out.`,
    );
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new StoreHttpError(
      scrub(
        `${label} refused the request (HTTP ${response.status}).${response.status === 401 || response.status === 403 ? " Check the store credentials in Settings." : ""}`,
        secret,
      ),
      response.status,
    );
  }
  return response;
}

async function readJson(response: Response): Promise<unknown> {
  const text = (await response.text()).slice(0, MAX_RESPONSE_BYTES);
  if (!text.trim()) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("The store returned an unreadable response.");
  }
}

function scrub(message: string, secret?: string): string {
  let clean = message;
  if (secret) clean = clean.split(secret).join("[redacted]");
  return clean.replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

function base64Url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function playPackageName(value: string): string {
  assertText(value, "Android package name", 200);
  if (!/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u.test(value)) {
    throw new TypeError("The Android application id is invalid.");
  }
  return value;
}

function parseTrack(
  body: Record<string, unknown>,
  track: string,
): GooglePlayTrackV1 {
  const releases = Array.isArray(body["releases"]) ? body["releases"] : [];
  return {
    releases: releases.map((entry) => {
      const record = (entry ?? {}) as Record<string, unknown>;
      return {
        ...(typeof record["countryTargeting"] === "object" &&
        record["countryTargeting"] !== null &&
        !Array.isArray(record["countryTargeting"])
          ? {
              countryTargeting: record["countryTargeting"] as Record<
                string,
                unknown
              >,
            }
          : {}),
        ...(typeof record["inAppUpdatePriority"] === "number"
          ? { inAppUpdatePriority: record["inAppUpdatePriority"] }
          : {}),
        ...(typeof record["name"] === "string" ? { name: record["name"] } : {}),
        raw: { ...record },
        ...(Array.isArray(record["releaseNotes"])
          ? {
              releaseNotes: record["releaseNotes"]
                .filter(
                  (note): note is { language: string; text: string } =>
                    typeof note === "object" &&
                    note !== null &&
                    typeof (note as Record<string, unknown>)["language"] ===
                      "string" &&
                    typeof (note as Record<string, unknown>)["text"] ===
                      "string",
                )
                .map((note) => ({ language: note.language, text: note.text })),
            }
          : {}),
        status: String(record["status"] ?? "unknown"),
        ...(typeof record["userFraction"] === "number"
          ? { userFraction: record["userFraction"] }
          : {}),
        versionCodes: Array.isArray(record["versionCodes"])
          ? record["versionCodes"].map(String)
          : [],
      };
    }),
    track,
  };
}

function playTrack(value: string): string {
  assertText(value, "Google Play track", 64);
  if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(value)) {
    throw new TypeError("The Google Play track name is invalid.");
  }
  return value;
}

function appleIdentifier(value: string, label: string): string {
  assertIdentifier(value, label);
  return value;
}

function appleProcessingState(value: unknown): AppStoreProcessingStateV1 {
  return value === "FAILED" ||
    value === "INVALID" ||
    value === "VALID" ||
    value === "PROCESSING"
    ? value
    : "PROCESSING";
}

function shellQuote(value: string): string {
  if (!/^[A-Za-z0-9_./:@+-]*$/u.test(value)) {
    return `'${value.replace(/'/gu, `'\\''`)}'`;
  }
  return value;
}

/** Used by tests and callers that only need a timestamp sanity check. */
export function assertStoreTimestamp(value: unknown): string {
  return assertTimestamp(value, "Store timestamp");
}
