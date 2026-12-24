const REVIEW_FILE =
  /(?:^|[\s`"'(,])((?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:md|mdx|rst|txt|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|swift|rb|sql))(?=$|[\s`"'),;:!?]|\.(?:\s|$))/giu;

/** Read a small, explicit set of files through the granted workspace reader. */
export async function loadLocalReviewEvidence(
  prompt: string,
  read: (path: string, lines: number) => Promise<string>,
): Promise<string | undefined> {
  const requestedPaths = [
    ...new Set(Array.from(prompt.matchAll(REVIEW_FILE), (match) => match[1]!)),
  ];
  if (
    /\broad\s?map\b/iu.test(prompt) &&
    !requestedPaths.some((path) => /road\s?map/iu.test(path))
  ) {
    requestedPaths.unshift("ROADMAP.md");
  }
  const paths = requestedPaths.slice(0, 3);
  if (paths.length === 0) return undefined;
  const excerpts = await Promise.all(
    paths.map(async (path) => {
      const excerpt = await read(path, 220).catch(() => "");
      // Only accept numbered file output from code.read. Directory listings,
      // missing paths and read errors are not source evidence.
      if (
        !excerpt.startsWith(`${path} (`) ||
        !/^.+ \(\s*\d+ lines\)$/u.test(excerpt.split("\n", 1)[0] ?? "")
      ) {
        return `${path}: no file excerpt available`;
      }
      const limit = 5_000;
      if (excerpt.length <= limit) return excerpt.trimEnd();
      const lastFullLine = excerpt.lastIndexOf("\n", limit);
      return `${excerpt.slice(0, lastFullLine)}\n[Excerpt truncated]`;
    }),
  );
  return excerpts.join("\n\n");
}
