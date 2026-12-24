import { createHash } from "node:crypto";

import {
  assertGitHubConnectionReconciliationJournalEntryV1,
  type GitHubConnectionReconciliationJournalEntryV1,
} from "@teyrin/contracts";
import { stableJson } from "@teyrin/local-state";

export type UnsignedGitHubConnectionReconciliationJournalEntryV1 = Omit<
  GitHubConnectionReconciliationJournalEntryV1,
  "entryHash"
>;

export function githubConnectionReconciliationEntryHashV1(
  entry: UnsignedGitHubConnectionReconciliationJournalEntryV1,
): string {
  assertGitHubConnectionReconciliationJournalEntryV1({
    ...entry,
    entryHash: "0".repeat(64),
  });
  return createHash("sha256").update(stableJson(entry)).digest("hex");
}
