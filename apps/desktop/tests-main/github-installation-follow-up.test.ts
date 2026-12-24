import assert from "node:assert/strict";
import test from "node:test";

import { requiresGitHubInstallationFollowUp } from "../src/main/github-installation-follow-up.js";

test("GitHub sign-in opens repository setup only for diagnosed empty access", () => {
  assert.equal(requiresGitHubInstallationFollowUp(0, "install_app"), true);
  assert.equal(
    requiresGitHubInstallationFollowUp(0, "select_repositories"),
    true,
  );
  assert.equal(requiresGitHubInstallationFollowUp(1, undefined), false);
});

test("GitHub sign-in never treats a repository-list failure as empty access", () => {
  assert.equal(requiresGitHubInstallationFollowUp(0, "reauthorize"), false);
  assert.equal(requiresGitHubInstallationFollowUp(0, undefined), false);
});
