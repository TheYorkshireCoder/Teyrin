import { stat } from "node:fs/promises";
import { basename } from "node:path";

import { resolveHostFilePath } from "./code-host-workspace.js";
import { isSecretFilename } from "./project-linked-tools.js";

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export interface UploadFileV1 {
  readonly bytes: number;
  readonly label: string;
  readonly path: string;
}

/**
 * Files a website may be offered: ones inside the folder the owner opened in
 * this chat (Rule 4), and never one that looks like it holds keys or
 * passwords (Rule 5). The owner still approves each upload.
 */
export function uploadResolver(
  root: string,
): (paths: readonly string[]) => Promise<readonly UploadFileV1[]> {
  return (paths) =>
    Promise.all(
      paths.map(async (path) => {
        const { fullPath, relPath } = await resolveHostFilePath(root, path);
        if (isSecretFilename(relPath) || isSecretFilename(basename(fullPath))) {
          throw new Error(
            `"${relPath}" looks like it holds keys or passwords, so it cannot be uploaded.`,
          );
        }
        const info = await stat(fullPath);
        if (!info.isFile()) throw new Error(`"${relPath}" is not a file.`);
        if (info.size > MAX_UPLOAD_BYTES) {
          throw new Error(`"${relPath}" is larger than 100 MB.`);
        }
        return { bytes: info.size, label: relPath, path: fullPath };
      }),
    );
}
