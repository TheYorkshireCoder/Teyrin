/*
 * Long pastes are attached as a text file, as in Claude. Such a file only
 * exists in memory (it has no path on disk), so it is imported by sending its
 * text rather than through the dropped-file route.
 */

const pastedTextFiles = new WeakSet<File>();

/** Wraps pasted text as an in-memory .txt file for the attachment flow. */
export function pastedTextFile(text: string): File {
  const stamp = new Date()
    .toISOString()
    .slice(0, 16)
    .replace("T", " ")
    .replace(":", ".");
  const file = new File([text], `Pasted text ${stamp}.txt`, {
    type: "text/plain",
  });
  pastedTextFiles.add(file);
  return file;
}

export function isPastedTextFile(file: File): boolean {
  return pastedTextFiles.has(file);
}
