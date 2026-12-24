import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ensurePrivateDirectory,
  writePrivateFile,
} from "../src/main/private-files.js";

test(
  "key files are owner-only and the secure folder is tightened",
  { skip: process.platform === "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "teyrin-private-files-"));
    try {
      const secure = join(root, "secure");
      await mkdir(secure, { mode: 0o755 });
      await ensurePrivateDirectory(secure);
      assert.equal((await stat(secure)).mode & 0o777, 0o700);

      const key = join(secure, "openai-api-key.enc");
      await writePrivateFile(key, "first");
      await writePrivateFile(key, "second");
      assert.equal((await stat(key)).mode & 0o777, 0o600);
      assert.equal(await readFile(key, "utf8"), "second");
      assert.deepEqual(await readdir(secure), ["openai-api-key.enc"]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  },
);
