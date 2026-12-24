import { spawnSync } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { argv, exit, platform } from "node:process";
import { fileURLToPath } from "node:url";

import {
  listAsarFileEntries,
  resolveAsarTarget,
} from "./check-package-artifact.mjs";

const BANNED_BUNDLE_FILE_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:id_rsa|id_ed25519|private\.pem|keychain)/i,
  /\.sqlite(?:3)?(?:-wal|-shm)?$/i,
  /(?:^|\/)secure\//i,
  /credentials.*\.json$/i,
];

export function findForbiddenDeveloperPreviewEntries(entries) {
  const blocked = [];
  for (const entry of entries) {
    if (BANNED_BUNDLE_FILE_PATTERNS.some((pattern) => pattern.test(entry))) {
      blocked.push(entry);
    }
  }
  return blocked;
}

export function verifyCodesignSummaryText(codesignVerboseOutput) {
  const hasRuntimeFlag = /\bflags=[^\n]*\b(runtime|0x10000)\b/i.test(
    codesignVerboseOutput,
  );
  const hasAuthority = /^Authority=/m.test(codesignVerboseOutput);
  return {
    hasAuthority,
    hasRuntimeFlag,
    ok: hasRuntimeFlag && hasAuthority,
  };
}

export async function verifyDeveloperPreviewBundle(targetPath, options = {}) {
  const { info, target } = await resolveAsarTarget(targetPath);
  if (!info || !info.isFile()) {
    throw new Error(`Developer Preview ASAR archive not found at ${target}.`);
  }
  const entries = listAsarFileEntries(await readFile(target));
  const forbidden = findForbiddenDeveloperPreviewEntries(entries);
  if (forbidden.length > 0) {
    throw new Error(
      `Developer Preview bundle contains forbidden private/credential files: ${forbidden.slice(0, 8).join(", ")}`,
    );
  }

  const quickStartPath = resolve(
    options.quickStartPath ?? "docs/TESTER_GUIDE.md",
  );
  const quickStartStat = await stat(quickStartPath).catch(() => undefined);
  if (
    !quickStartStat ||
    !quickStartStat.isFile() ||
    quickStartStat.size < 200
  ) {
    throw new Error(
      `The tester guide is missing or incomplete at ${quickStartPath}.`,
    );
  }

  let signatureVerified = false;
  let hardenedRuntime = false;
  if (
    (options.platform ?? platform) === "darwin" &&
    targetPath.endsWith(".app")
  ) {
    const runner =
      options.runCodesign ??
      ((args) => {
        const res = spawnSync("codesign", args, {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        const combined = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
        if (res.status !== 0) {
          throw new Error(
            `codesign ${args.join(" ")} failed (exit ${res.status}): ${combined.trim()}`,
          );
        }
        return combined;
      });
    runner(["--verify", "--deep", "--strict", targetPath]);
    const details = runner(["-dvv", targetPath]);
    const checked = verifyCodesignSummaryText(String(details ?? ""));
    signatureVerified = checked.hasAuthority;
    hardenedRuntime = checked.hasRuntimeFlag;
    if (!options.allowAdHoc && (!signatureVerified || !hardenedRuntime)) {
      throw new Error(
        `Developer Preview signature/hardened-runtime check incomplete: authority=${String(signatureVerified)}, hardenedRuntime=${String(hardenedRuntime)}`,
      );
    }
  }

  return {
    asarEntries: entries.length,
    hardenedRuntime,
    ok: true,
    quickStartPath,
    signatureVerified,
    target,
  };
}

async function main() {
  const targetArg = argv[2] ?? "apps/desktop/release/mac-arm64/Teyrin.app";
  const result = await verifyDeveloperPreviewBundle(targetArg);
  console.log(
    `Developer Preview readiness verified (${result.asarEntries} archive entries, signature=${result.signatureVerified}, hardenedRuntime=${result.hardenedRuntime}).`,
  );
}

const isEntrypoint =
  argv[1] && resolve(argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    exit(1);
  });
}
