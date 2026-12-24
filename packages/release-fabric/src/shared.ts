/*
 * Shared release vocabulary used by discovery, build plans and release runs.
 * Kept in one module so a profile, a plan and a stored run can never drift into
 * different spellings of the same platform or build kind.
 */

export type BuildPlatformV1 =
  | "android"
  | "ios"
  | "linux"
  | "macos"
  | "web"
  | "windows";

export const BUILD_PLATFORMS_V1 = [
  "android",
  "ios",
  "linux",
  "macos",
  "web",
  "windows",
] as const satisfies readonly BuildPlatformV1[];

/** What kind of build is being produced. */
export type BuildKindV1 = "debug" | "preview" | "production" | "release" | "test";

export const BUILD_KINDS_V1 = [
  "debug",
  "preview",
  "production",
  "release",
  "test",
] as const satisfies readonly BuildKindV1[];

/** Where the build runs. */
export type BuildEnvironmentV1 =
  | "github_actions"
  | "local"
  | "remote_eas"
  | "store_ci";

export const BUILD_ENVIRONMENTS_V1 = [
  "github_actions",
  "local",
  "remote_eas",
  "store_ci",
] as const satisfies readonly BuildEnvironmentV1[];

/** Why a build cannot start yet, in words the owner can act on. */
export interface BuildBlockerV1 {
  readonly code:
    | "artifact_missing"
    | "command_missing"
    | "credential_missing"
    | "expenditure_not_authorised"
    | "host_incompatible"
    | "network_not_authorised"
    | "signing_missing";
  readonly detail: string;
}
