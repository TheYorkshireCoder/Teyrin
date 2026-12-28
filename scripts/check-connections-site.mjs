import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Ensures the public `site/connections.html` catalogue names every connector ID
 * declared in `apps/desktop/src/main/connector-directory.ts` and matches the
 * exact count advertised in copy.
 */
export function auditConnectionsSite(rootDir = process.cwd()) {
  const dirSrc = readFileSync(
    resolve(rootDir, "apps/desktop/src/main/connector-directory.ts"),
    "utf8",
  );
  const html = readFileSync(resolve(rootDir, "site/connections.html"), "utf8");
  const ids = [
    ...new Set([...dirSrc.matchAll(/^\s*id:\s*"([^"]+)"/gm)].map((m) => m[1])),
  ];

  // Match connector slugs cleanly (postgres uses postgresql.svg in site/img/logos/).
  const aliases = { postgres: ["postgres", "postgresql"] };
  const missing = ids.filter((id) => {
    const needles = aliases[id] ?? [id];
    return !needles.some((needle) =>
      new RegExp(`logos/${needle}\\.svg|\\b${needle}\\b`, "i").test(html),
    );
  });

  const advertisedCounts = [
    ...html.matchAll(
      /\b(\d+)\s+(?:integrations|built-in connections|connections)\b/gi,
    ),
  ].map((m) => Number(m[1]));

  const countMismatches = advertisedCounts.filter(
    (count) => count !== ids.length,
  );

  return {
    advertisedCounts,
    countMismatches,
    missing,
    ok: missing.length === 0 && countMismatches.length === 0,
    totalDirectoryIds: ids.length,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = auditConnectionsSite();
  if (!result.ok) {
    console.error(
      "Connections site mismatch:",
      JSON.stringify(result, null, 2),
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Connections site matches all ${result.totalDirectoryIds} directory entries.`,
    );
  }
}
