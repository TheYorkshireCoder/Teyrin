import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  type AuthenticatedControlPlaneSessionV2,
} from "@teyrin/contracts";
import { createBoundedProviderAdapter } from "@teyrin/model-fabric";
import { buildOfficeFile } from "@teyrin/office-writer";
import { unzipSync } from "fflate";

import {
  documentTools,
  type DocumentToolHandlersV1,
} from "../src/main/chat-tools.js";
import type { CodeSandboxV1 } from "../src/main/code-sandbox.js";
import {
  CodeWorkspaces,
  type CodeWorkspaceV1,
} from "../src/main/code-workspaces.js";
import {
  documentTypeOf,
  NOT_SAVED,
  saveDocumentsToFolder,
  withTypeOf,
} from "../src/main/document-folder.js";
import {
  filterActiveCodingSessionTools,
  wantsDocumentsInCoding,
} from "../src/main/founder-runtime-chat-tools.js";
import { FounderDesktopRuntime } from "../src/main/founder-runtime.js";
import { HostGit } from "../src/main/host-git.js";
import { SeatbeltCodeSandbox } from "../src/main/seatbelt-code-sandbox.js";

const PDF = { bytes: Buffer.from([1, 0, 255, 2]), fileName: "Quote 7.pdf" };
const XLSX = { bytes: Buffer.from([3, 0, 254, 4]), fileName: "Quote 7.xlsx" };
const DOCX = { bytes: Buffer.from([5, 0, 253, 6]), fileName: "Quote 7.docx" };

const noSandbox: CodeSandboxV1 = {
  importFolder: async () => undefined,
  removeWorkspace: async () => undefined,
  run: async () => ({
    exitCode: 1,
    output: "not expected",
    timedOut: false,
    truncated: false,
  }),
  workspacePath: (id) => `/workspaces/${id}`,
};

async function withFolder(
  run: (parts: {
    readonly folder: string;
    readonly save: (
      saveTo: string,
      documents?: readonly (typeof PDF)[],
      owner?: string,
    ) => ReturnType<typeof saveDocumentsToFolder>;
    readonly workspace: CodeWorkspaceV1;
    readonly workspaces: CodeWorkspaces;
  }) => Promise<void>,
  options: { readonly git?: boolean } = {},
): Promise<void> {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "teyrin-doc-folder-")),
  );
  const folder = join(directory, "Mill Lane");
  mkdirSync(folder);
  if (options.git) {
    const git = (...args: string[]) =>
      assert.equal(
        spawnSync(
          "git",
          ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args],
          { cwd: folder },
        ).status,
        0,
      );
    git("init", "-q");
    writeFileSync(join(folder, "readme.md"), "hello\n");
    git("add", ".");
    git("commit", "-q", "-m", "start");
  }
  let stored: readonly CodeWorkspaceV1[] = [];
  const workspaces = new CodeWorkspaces(
    noSandbox,
    { load: () => stored, save: (next) => (stored = next) },
    new HostGit(),
  );
  try {
    const workspace = await workspaces.openFolder(folder);
    await run({
      folder,
      save: (saveTo, documents = [DOCX], owner = "chat_1") =>
        saveDocumentsToFolder({
          classification: "confidential",
          documents,
          owner,
          root: folder,
          saveTo,
          workspaceId: workspace.id,
          workspaces,
        }),
      workspace,
      workspaces,
    });
  } finally {
    await rm(directory, { force: true, recursive: true, maxRetries: 5 });
  }
}

test("a document goes into the folder byte for byte, under the name asked for", async () => {
  await withFolder(async ({ folder, save }) => {
    const { message, paths } = await save("quote.docx");
    assert.deepEqual(paths, ["quote.docx"]);
    assert.match(message, /Saved in the project folder as "quote\.docx"/u);
    assert.deepEqual(readFileSync(join(folder, "quote.docx")), DOCX.bytes);

    // Models repeat the full path, or put the folder's own name in front.
    assert.deepEqual((await save(join(folder, "full.docx"))).paths, [
      "full.docx",
    ]);
    assert.deepEqual((await save("quotes/new/patel")).paths, [
      "quotes/new/patel.docx",
    ]);
    // A folder keeps the document's own name.
    assert.deepEqual((await save("quotes")).paths, ["quotes/Quote 7.docx"]);
    assert.deepEqual((await save(".")).paths, ["Quote 7.docx"]);
    assert.deepEqual((await save("Rev 1.2")).paths, ["Rev 1.2.docx"]);
    assert.equal(
      readdirSync(folder).some((name) => name.includes("teyrin-tmp")),
      false,
    );
  });
});

test("only the type that was named is saved, and every file when none was", async () => {
  await withFolder(async ({ folder, save }) => {
    const all = [PDF, XLSX, DOCX];
    assert.deepEqual((await save("quote.docx", all)).paths, ["quote.docx"]);
    assert.deepEqual((await save("job 7", all)).paths, [
      "job 7.pdf",
      "job 7.xlsx",
      "job 7.docx",
    ]);
    const other = await save("letter.docx", [PDF]);
    assert.deepEqual(other.paths, ["letter.pdf"]);
    assert.match(other.message, /No \.docx file was made/u);
    assert.deepEqual(readFileSync(join(folder, "letter.pdf")), PDF.bytes);
  });
  assert.equal(documentTypeOf("a/b.XLSX"), "xlsx");
  assert.equal(documentTypeOf("Rev 1.2"), undefined);
  const priced = ["pdf", "xlsx", "docx"];
  assert.deepEqual(withTypeOf({}, "quote.docx", priced), {
    formats: ["docx"],
  });
  assert.deepEqual(withTypeOf({ formats: ["docx"] }, "quote.docx", priced), {
    formats: ["docx"],
  });
  assert.deepEqual(withTypeOf({}, "plan.xer", ["project_xml", "p6_xer"]), {
    formats: ["p6_xer"],
  });
  assert.deepEqual(withTypeOf({}, "plan.docx", ["project_xml", "pdf"]), {});
});

test("a file already in the folder is never overwritten", async () => {
  await withFolder(async ({ folder, save }) => {
    writeFileSync(join(folder, "quote.docx"), "the person's own quote");
    const first = await save("quote.docx");
    assert.deepEqual(first.paths, ["quote (2).docx"]);
    assert.match(first.message, /already has a file called "quote\.docx"/u);
    assert.equal(
      readFileSync(join(folder, "quote.docx"), "utf8"),
      "the person's own quote",
    );

    // The same chat's next version takes the place of its own last one…
    const own = await save("letter.docx");
    assert.deepEqual(own.paths, ["letter.docx"]);
    const newer = { ...DOCX, bytes: Buffer.from("newer") };
    const again = await save("letter.docx", [newer]);
    assert.deepEqual(again.paths, ["letter.docx"]);
    assert.match(again.message, /in place of the version you saved/u);
    // …but not another chat's, nor one the person has changed since.
    assert.deepEqual((await save("letter.docx", [DOCX], "chat_2")).paths, [
      "letter (2).docx",
    ]);
    writeFileSync(join(folder, "letter.docx"), "edited by hand");
    assert.deepEqual((await save("letter.docx")).paths, ["letter (3).docx"]);
    assert.equal(
      readFileSync(join(folder, "letter.docx"), "utf8"),
      "edited by hand",
    );
  });
});

test("a restricted document is only put in a folder by the person", async () => {
  await withFolder(async ({ folder, workspace, workspaces }) => {
    const refused = await saveDocumentsToFolder({
      classification: "restricted",
      documents: [DOCX],
      owner: "chat_1",
      root: folder,
      saveTo: "quote.docx",
      workspaceId: workspace.id,
      workspaces,
    });
    assert.ok(refused.message.startsWith(NOT_SAVED));
    assert.deepEqual(readdirSync(folder), []);
  });
});

test("nothing is written outside the folder, through a link, or in .git", async () => {
  await withFolder(
    async ({ folder, save }) => {
      const outside = join(folder, "..", "outside");
      const directoryLink = join(folder, "link");
      const danglingLink = join(folder, "dangling.docx");
      mkdirSync(outside);
      symlinkSync(
        outside,
        directoryLink,
        process.platform === "win32" ? "junction" : "dir",
      );
      try {
        symlinkSync(join(outside, "gone.docx"), danglingLink, "file");
        try {
          for (const saveTo of [
            "../outside/x.docx",
            join(outside, "x.docx"),
            "link/x.docx",
            "link",
            "dangling.docx",
            ".git/x.docx",
            ".GIT/hooks/x.docx",
            "a/../../outside/x.docx",
          ])
            await assert.rejects(save(saveTo), Error, saveTo);
          assert.deepEqual(readdirSync(outside), []);
          assert.equal(existsSync(join(folder, ".git", "x.docx")), false);
        } finally {
          unlinkSync(danglingLink);
        }
      } finally {
        unlinkSync(directoryLink);
      }
    },
    { git: true },
  );
});

test("a saved document can be undone, and undo leaves the person's files alone", async () => {
  for (const git of [false, true])
    await withFolder(
      async ({ folder, save, workspace, workspaces }) => {
        writeFileSync(join(folder, "quote.docx"), "mine");
        await workspaces.checkpoint(workspace.id, "Before");
        const before =
          workspaces.get(workspace.id).checkpoints.at(-1)?.commit ??
          workspace.baseCommit;
        await save("quote.docx");
        assert.ok(existsSync(join(folder, "quote (2).docx")));
        await workspaces.undoTo(workspace.id, before);
        assert.equal(existsSync(join(folder, "quote (2).docx")), false);
        assert.equal(readFileSync(join(folder, "quote.docx"), "utf8"), "mine");
      },
      { git },
    );
});

// The sandbox test runs natively on Linux with system bash and on macOS inside
// a real SeatbeltCodeSandbox (using macOS Bash 3.2 and BSD /bin/mv & /bin/ln).
const macSeatbelt = { skip: process.platform !== "darwin" };
test(
  "real Mac Seatbelt sandbox writes and saves documents atomically without stray files",
  macSeatbelt,
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "teyrin-mac-seatbelt-doc-")),
    );
    const sandbox = new SeatbeltCodeSandbox(root);
    const id = "ws_mac_sandbox_1";
    let stored: readonly CodeWorkspaceV1[] = [
      {
        baseBranch: "main",
        baseCommit: "a".repeat(40),
        checkpoints: [],
        createdAt: "2026-12-26T10:00:00.000Z",
        id,
        name: "mac-sandbox",
        source: { kind: "clone", url: "https://github.com/acme/site" },
      } as unknown as CodeWorkspaceV1,
    ];
    const workspaces = new CodeWorkspaces(
      sandbox,
      { load: () => stored, save: (next) => (stored = next) },
      new HostGit(),
    );
    try {
      const wsDir = sandbox.workspacePath(id);
      mkdirSync(wsDir, { recursive: true });
      // Initialize minimal git repo inside sandbox workspace so checkpoints succeed.
      spawnSync("git", ["init", "-q", "-b", "main"], { cwd: wsDir });
      spawnSync("git", ["config", "user.email", "test@example.com"], {
        cwd: wsDir,
      });
      spawnSync("git", ["config", "user.name", "Test"], { cwd: wsDir });
      writeFileSync(join(wsDir, "seed.txt"), "seed\n");
      spawnSync("git", ["add", "-A"], { cwd: wsDir });
      spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: wsDir });

      // 1. Plain text write (overwrite & createOnly) and byte-for-byte read-back.
      const msg = await workspaces.write(
        id,
        "readme.md",
        "hello!\n",
        "Write readme",
      );
      assert.match(msg, /Wrote readme\.md \(7 bytes\)/u);
      assert.equal(readFileSync(join(wsDir, "readme.md"), "utf8"), "hello!\n");
      await assert.rejects(() =>
        workspaces.write(id, "readme.md", "clash", "Clash", undefined, {
          createOnly: true,
        }),
      );
      assert.equal(readFileSync(join(wsDir, "readme.md"), "utf8"), "hello!\n");
      await workspaces.write(
        id,
        "created.txt",
        "fresh\n",
        "Create fresh",
        undefined,
        { createOnly: true },
      );
      assert.equal(readFileSync(join(wsDir, "created.txt"), "utf8"), "fresh\n");

      // 2. Document save: real generated OOXML DOCX with spaces in filename,
      //    replacement, collision, external edit collision.
      const builtDocx = await buildOfficeFile({
        blocks: [
          {
            text: "Seatbelt verified quote payload for Mrs Patel.",
            type: "paragraph",
          },
        ],
        kind: "document",
        title: "Quote Pack 2026",
      });
      const payload = Buffer.from(builtDocx.bytes);
      const first = await workspaces.saveDocument(
        id,
        {
          bytes: payload,
          extension: "docx",
          fileName: "Quote Pack 2026.docx",
          path: "out/Quote Pack 2026.docx",
        },
        "chat_1",
      );
      assert.equal(first.path, "out/Quote Pack 2026.docx");
      assert.equal(first.replaced, false);
      const savedDocx = readFileSync(join(wsDir, "out/Quote Pack 2026.docx"));
      assert.deepEqual(savedDocx, payload);
      const unzipped = unzipSync(new Uint8Array(savedDocx));
      assert.ok(unzipped["word/document.xml"], "word/document.xml missing");
      const docXml = Buffer.from(unzipped["word/document.xml"]).toString(
        "utf8",
      );
      assert.match(docXml, /Seatbelt verified quote payload for Mrs Patel\./u);

      // Verify saveDocument already recorded a real checkpoint on refs/teyrin/checkpoint.
      const savedCp = workspaces.get(id).checkpoints.at(-1);
      assert.ok(savedCp, "saveDocument must record a Seatbelt checkpoint");
      assert.match(savedCp.commit, /^[a-f0-9]{40}$/u);
      const savedRefCheck = spawnSync(
        "git",
        ["rev-parse", "refs/teyrin/checkpoint"],
        { cwd: wsDir, encoding: "utf8" },
      );
      assert.equal(savedRefCheck.status, 0);
      assert.equal(savedRefCheck.stdout.trim(), savedCp.commit);

      // Creating a new file and explicitly checkpointing must advance refs/teyrin/checkpoint.
      writeFileSync(join(wsDir, "out/seatbelt-note.txt"), "verified\n");
      const cp = await workspaces.checkpoint(id, "After real DOCX save");
      assert.ok(cp, "Seatbelt checkpoint must succeed");
      assert.match(cp.commit, /^[a-f0-9]{40}$/u);
      const refCheck = spawnSync(
        "git",
        ["rev-parse", "refs/teyrin/checkpoint"],
        { cwd: wsDir, encoding: "utf8" },
      );
      assert.equal(refCheck.status, 0);
      assert.equal(refCheck.stdout.trim(), cp.commit);
      assert.ok(workspaces.get(id).checkpoints.length >= 2);

      const v2 = Buffer.from("updated-docx-bytes");
      const replaced = await workspaces.saveDocument(
        id,
        {
          bytes: v2,
          extension: "docx",
          fileName: "Quote Pack 2026.docx",
          path: "out/Quote Pack 2026.docx",
        },
        "chat_1",
      );
      assert.equal(replaced.path, "out/Quote Pack 2026.docx");
      assert.equal(replaced.replaced, true);
      assert.deepEqual(
        readFileSync(join(wsDir, "out/Quote Pack 2026.docx")),
        v2,
      );

      const otherChat = await workspaces.saveDocument(
        id,
        {
          bytes: payload,
          extension: "docx",
          fileName: "Quote Pack 2026.docx",
          path: "out/Quote Pack 2026.docx",
        },
        "chat_2",
      );
      assert.equal(otherChat.path, "out/Quote Pack 2026 (2).docx");
      assert.deepEqual(
        readFileSync(join(wsDir, "out/Quote Pack 2026 (2).docx")),
        payload,
      );

      // 3. Denied write (read-only directory) reports failure, keeps existing files, leaves no temp files.
      if (process.getuid?.() !== 0) {
        const roDir = join(wsDir, "readonly-dir");
        mkdirSync(roDir);
        writeFileSync(join(roDir, "keep.txt"), "keep\n");
        chmodSync(roDir, 0o555);
        try {
          await assert.rejects(() =>
            workspaces.write(id, "readonly-dir/blocked.txt", "nope", "Blocked"),
          );
          assert.equal(readFileSync(join(roDir, "keep.txt"), "utf8"), "keep\n");
          assert.equal(existsSync(join(roDir, "blocked.txt")), false);
          assert.deepEqual(
            readdirSync(roDir).filter((n) => n.startsWith(".teyrin-tmp-")),
            [],
          );
        } finally {
          chmodSync(roDir, 0o755);
        }
      }

      // 4. Rejected destinations (.git, traversal, symlink) leave no destination or stray temp files.
      await assert.rejects(() =>
        workspaces.saveDocument(
          id,
          {
            bytes: payload,
            extension: "docx",
            fileName: "Quote.docx",
            path: ".git/quote.docx",
          },
          "chat_1",
        ),
      );
      await assert.rejects(() =>
        workspaces.write(id, ".GIT/config", "bad", "Reject .git"),
      );
      symlinkSync("/tmp", join(wsDir, "escape-link"));
      await assert.rejects(() =>
        workspaces.write(id, "escape-link/pwn.txt", "bad", "Reject symlink"),
      );

      // Zero stray .teyrin-tmp-* files in root or out/
      assert.deepEqual(
        readdirSync(wsDir).filter((n) => n.startsWith(".teyrin-tmp-")),
        [],
      );
      assert.deepEqual(
        readdirSync(join(wsDir, "out")).filter((n) =>
          n.startsWith(".teyrin-tmp-"),
        ),
        [],
      );
    } finally {
      await sandbox.removeWorkspace(id).catch(() => undefined);
      rmSync(root, { force: true, recursive: true });
    }
  },
);

test("Finding 1: non-git Undo preserves pre-existing text and binary files edited after an earlier checkpoint", async () => {
  await withFolder(
    async ({ folder, save, workspace, workspaces }) => {
      const originalText = "Keep my original notes.\n";
      const originalBin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
      writeFileSync(join(folder, "original.txt"), originalText, "utf8");
      writeFileSync(join(folder, "photo.bin"), originalBin);

      // Checkpoint 1: save first.docx (does NOT touch original.txt yet)
      await save("first.docx");
      const cp1 = workspaces.get(workspace.id).checkpoints.at(-1)!.commit;

      // Checkpoint 2: edit original.txt and create a truly new file
      await workspaces.write(
        workspace.id,
        "original.txt",
        "Edited by Teyrin\n",
        "Edit original",
      );
      await workspaces.write(
        workspace.id,
        "created-later.txt",
        "temp\n",
        "Create temp",
      );
      await workspaces.deletePath(workspace.id, "photo.bin", "Delete binary");

      // Undo back to checkpoint 1:
      // - first.docx MUST survive
      // - original.txt MUST be restored to its pre-edit bytes (NOT deleted!)
      // - photo.bin MUST be restored byte-for-byte
      // - created-later.txt (truly new after cp1) MUST be removed
      await workspaces.undoTo(workspace.id, cp1);
      assert.deepEqual(readFileSync(join(folder, "first.docx")), DOCX.bytes);
      assert.equal(
        readFileSync(join(folder, "original.txt"), "utf8"),
        originalText,
      );
      assert.deepEqual(readFileSync(join(folder, "photo.bin")), originalBin);
      assert.equal(existsSync(join(folder, "created-later.txt")), false);

      // External-edit conflict guard: if the user edits first.docx outside Teyrin,
      // undo to baseCommit refuses without overwriting ANY path or dropping history.
      const checkpointsBeforeConflict = [
        ...workspaces.get(workspace.id).checkpoints,
      ];
      writeFileSync(join(folder, "first.docx"), "edited in Word by owner");
      await assert.rejects(
        () => workspaces.undoTo(workspace.id, workspace.baseCommit),
        /changed outside Teyrin/u,
      );
      assert.equal(
        readFileSync(join(folder, "first.docx"), "utf8"),
        "edited in Word by owner",
      );
      assert.equal(
        readFileSync(join(folder, "original.txt"), "utf8"),
        originalText,
      );
      assert.deepEqual(readFileSync(join(folder, "photo.bin")), originalBin);
      assert.deepEqual(
        workspaces.get(workspace.id).checkpoints,
        checkpointsBeforeConflict,
      );

      // Refuse to overwrite a symlink or a file protected by the OS.
      const outsideTarget = join(folder, "..", "outside-secret.txt");
      writeFileSync(outsideTarget, "secret");
      symlinkSync(outsideTarget, join(folder, "bad-link.txt"));
      await assert.rejects(
        () =>
          workspaces.write(
            workspace.id,
            "bad-link.txt",
            "overwrite",
            "Overwrite link",
          ),
        Error,
      );
      assert.equal(readFileSync(outsideTarget, "utf8"), "secret");

      if (process.platform === "win32" || (process.getuid?.() ?? 0) !== 0) {
        const unreadable = join(folder, "locked.txt");
        writeFileSync(unreadable, "private");
        chmodSync(unreadable, 0o000);
        try {
          await assert.rejects(
            () =>
              workspaces.write(
                workspace.id,
                "locked.txt",
                "new",
                "Overwrite locked",
              ),
            process.platform === "win32"
              ? { code: "EPERM" }
              : /Could not read/u,
          );
        } finally {
          chmodSync(unreadable, 0o644);
        }
        assert.equal(readFileSync(unreadable, "utf8"), "private");
      }
    },
    { git: false },
  );
});

test("Finding 2: Git Undo preserves unrelated untracked work and refuses to overwrite external edits", async () => {
  await withFolder(
    async ({ folder, save, workspace, workspaces }) => {
      await save("first.docx");
      const cp1 = workspaces.get(workspace.id).checkpoints.at(-1)!.commit;
      await save("second.docx");

      // User creates an unrelated untracked file and stages an unrelated change.
      writeFileSync(join(folder, "independent.txt"), "do not delete me\n");
      writeFileSync(join(folder, "staged-other.txt"), "keep staged\n");
      assert.equal(
        spawnSync("git", ["add", "staged-other.txt"], { cwd: folder }).status,
        0,
      );

      // Undo to checkpoint 1 (same HEAD): second.docx goes, unrelated untracked & staged stay!
      await workspaces.undoTo(workspace.id, cp1);
      assert.equal(existsSync(join(folder, "second.docx")), false);
      assert.deepEqual(readFileSync(join(folder, "first.docx")), DOCX.bytes);
      assert.equal(
        readFileSync(join(folder, "independent.txt"), "utf8"),
        "do not delete me\n",
      );
      assert.equal(
        spawnSync("git", ["diff", "--cached", "--name-status"], {
          cwd: folder,
          encoding: "utf8",
        }).stdout.trim(),
        "A\tstaged-other.txt",
      );

      // Move HEAD forward between checkpoints, then undo back across HEAD:
      // unrelated staged-other.txt MUST STILL remain staged!
      await save("before-commit.docx");
      const cpBeforeCommit = workspaces
        .get(workspace.id)
        .checkpoints.at(-1)!.commit;
      assert.equal(
        spawnSync("git", ["add", "before-commit.docx"], { cwd: folder }).status,
        0,
      );
      assert.equal(
        spawnSync(
          "git",
          [
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@example.test",
            "commit",
            "--only",
            "-q",
            "-m",
            "advance head",
            "--",
            "before-commit.docx",
          ],
          { cwd: folder },
        ).status,
        0,
      );
      await save("after-commit.docx");
      // Stage unrelated files AFTER the post-HEAD checkpoint so they are not in affectedPaths.
      writeFileSync(
        join(folder, "staged-after-head.txt"),
        "must stay staged\n",
      );
      assert.equal(
        spawnSync("git", ["add", "staged-after-head.txt"], { cwd: folder })
          .status,
        0,
      );
      await workspaces.undoTo(workspace.id, cpBeforeCommit);
      assert.equal(existsSync(join(folder, "after-commit.docx")), false);
      assert.equal(
        spawnSync("git", ["diff", "--cached", "--name-status"], {
          cwd: folder,
          encoding: "utf8",
        }).stdout.trim(),
        "A\tstaged-after-head.txt\nA\tstaged-other.txt",
      );
      assert.equal(
        spawnSync("git", ["symbolic-ref", "--short", "HEAD"], {
          cwd: folder,
          encoding: "utf8",
        }).stdout.trim(),
        spawnSync("git", ["symbolic-ref", "--short", "HEAD"], {
          cwd: folder,
          encoding: "utf8",
        }).stdout.trim(),
      );

      // External edit to a Teyrin-generated file blocks undo safely without touching disk, index, or checkpoints.
      await save("third.docx");
      const checkpointsSnapshot = [...workspaces.get(workspace.id).checkpoints];
      const stagedBefore = spawnSync(
        "git",
        ["diff", "--cached", "--name-status"],
        { cwd: folder, encoding: "utf8" },
      ).stdout;
      writeFileSync(join(folder, "third.docx"), "owner edited in Word");
      await assert.rejects(
        () => workspaces.undoTo(workspace.id, cpBeforeCommit),
        /changed outside Teyrin/u,
      );
      assert.equal(
        readFileSync(join(folder, "third.docx"), "utf8"),
        "owner edited in Word",
      );
      assert.equal(
        readFileSync(join(folder, "independent.txt"), "utf8"),
        "do not delete me\n",
      );
      assert.equal(
        spawnSync("git", ["diff", "--cached", "--name-status"], {
          cwd: folder,
          encoding: "utf8",
        }).stdout,
        stagedBefore,
      );
      assert.deepEqual(
        workspaces.get(workspace.id).checkpoints,
        checkpointsSnapshot,
      );

      // Staged conflict on an affected path must also fail closed without mutating anything.
      writeFileSync(join(folder, "third.docx"), DOCX.bytes);
      writeFileSync(join(folder, "conflict-stage.txt"), "v1\n");
      await workspaces.checkpoint(workspace.id, "Track conflict-stage");
      const cpConflict = workspaces
        .get(workspace.id)
        .checkpoints.at(-1)!.commit;
      await workspaces.write(
        workspace.id,
        "conflict-stage.txt",
        "v2\n",
        "Edit conflict-stage",
      );
      writeFileSync(join(folder, "conflict-stage.txt"), "staged-external\n");
      assert.equal(
        spawnSync("git", ["add", "conflict-stage.txt"], { cwd: folder }).status,
        0,
      );
      const cpListBeforeStageConflict = [
        ...workspaces.get(workspace.id).checkpoints,
      ];
      await assert.rejects(
        () => workspaces.undoTo(workspace.id, cpConflict),
        /staged changes/u,
      );
      assert.equal(
        readFileSync(join(folder, "conflict-stage.txt"), "utf8"),
        "staged-external\n",
      );
      assert.deepEqual(
        workspaces.get(workspace.id).checkpoints,
        cpListBeforeStageConflict,
      );
    },
    { git: true },
  );
});

test("Finding 4: non-git Undo snapshots persist across restart and fail closed when missing", async () => {
  const root = mkdtempSync(join(tmpdir(), "teyrin-nongit-persist-"));
  const folder = join(root, "folder");
  const snapshotRootDir = join(root, "snapshots");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "notes.txt"), "v0\n", "utf8");
  let stored: readonly CodeWorkspaceV1[] = [];
  const makeWorkspaces = (snapDir?: string) =>
    new CodeWorkspaces(
      noSandbox,
      { load: () => stored, save: (next) => (stored = next) },
      new HostGit(),
      undefined,
      snapDir ? { snapshotRootDir: snapDir } : {},
    );
  try {
    const first = makeWorkspaces(snapshotRootDir);
    const ws = await first.openFolder(folder);
    await first.write(ws.id, "notes.txt", "v1\n", "Edit 1");
    await first.saveDocument(
      ws.id,
      {
        bytes: DOCX.bytes,
        extension: "docx",
        fileName: "Quote.docx",
        path: "quote.docx",
      },
      "chat_1",
    );
    assert.equal(first.get(ws.id).checkpoints.length, 2);

    const wsSnapDir = join(snapshotRootDir, ws.id);
    const blobsDir = join(wsSnapDir, "blobs");
    if (process.platform !== "win32") {
      assert.equal(statSync(wsSnapDir).mode & 0o777, 0o700);
      assert.equal(statSync(blobsDir).mode & 0o777, 0o700);
      assert.equal(statSync(join(wsSnapDir, "state.json")).mode & 0o777, 0o600);
      for (const blobName of readdirSync(blobsDir)) {
        assert.equal(statSync(join(blobsDir, blobName)).mode & 0o777, 0o600);
      }
    }

    // Simulate app restart with a fresh CodeWorkspaces over the same store + snapshot dir.
    const restarted = makeWorkspaces(snapshotRootDir);
    await restarted.undoTo(ws.id, ws.baseCommit);
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "v0\n");
    assert.equal(existsSync(join(folder, "quote.docx")), false);
    assert.equal(restarted.get(ws.id).checkpoints.length, 0);

    // Corrupt state.json -> must fail closed without touching disk or history.
    await restarted.write(ws.id, "notes.txt", "v2\n", "Edit 2");
    assert.equal(restarted.get(ws.id).checkpoints.length, 1);
    const cpV2 = restarted.get(ws.id).checkpoints[0]!.commit;
    const stateFile = join(snapshotRootDir, ws.id, "state.json");
    const goodStateJson = readFileSync(stateFile, "utf8");
    writeFileSync(stateFile, "{corrupt json");
    const withCorruptState = makeWorkspaces(snapshotRootDir);
    await assert.rejects(
      () => withCorruptState.undoTo(ws.id, ws.baseCommit),
      /not available/u,
    );
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "v2\n");
    assert.equal(withCorruptState.get(ws.id).checkpoints.length, 1);

    // Restore state.json, tamper with a blob -> SHA-256 verification must fail closed!
    writeFileSync(stateFile, goodStateJson);
    const blobFiles = readdirSync(blobsDir);
    assert.ok(blobFiles.length > 0);
    const targetBlob = join(blobsDir, blobFiles[0]!);
    writeFileSync(targetBlob, Buffer.from("tampered-bytes"));
    const withTamperedBlob = makeWorkspaces(snapshotRootDir);
    await assert.rejects(
      () => withTamperedBlob.undoTo(ws.id, cpV2),
      /not available/u,
    );
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "v2\n");
    assert.equal(withTamperedBlob.get(ws.id).checkpoints.length, 1);

    // Now test missing snapshots (no storageDir / evicted snapshots):
    // Undo MUST refuse and MUST NOT drop checkpoint history or report success.
    const withoutSnapshots = makeWorkspaces(undefined);
    await assert.rejects(
      () => withoutSnapshots.undoTo(ws.id, ws.baseCommit),
      /not available/u,
    );
    assert.equal(readFileSync(join(folder, "notes.txt"), "utf8"), "v2\n");
    assert.equal(withoutSnapshots.get(ws.id).checkpoints.length, 1);

    // Eviction above maxSnapshotBytes bound: oldest intermediate snapshot evicted,
    // newest snapshot still restores, undoing to evicted snapshot fails closed.
    const evictFolder = join(root, "evict-folder");
    const evictSnapDir = join(root, "evict-snaps");
    mkdirSync(evictFolder, { recursive: true });
    writeFileSync(join(evictFolder, "big.txt"), "0".repeat(40), "utf8");
    const { NonGitHostTracker } =
      await import("../src/main/code-host-workspace.js");
    const tracker = new NonGitHostTracker(evictFolder, {
      maxSnapshotBytes: 90,
      storageDir: evictSnapDir,
    });
    await tracker.recordBeforeMutation(["big.txt"]);
    writeFileSync(join(evictFolder, "big.txt"), "1".repeat(40), "utf8");
    const snap1 = (await tracker.checkpoint("step 1"))!;
    writeFileSync(join(evictFolder, "big.txt"), "2".repeat(40), "utf8");
    const snap2 = (await tracker.checkpoint("step 2"))!;
    const trackerReloaded = new NonGitHostTracker(evictFolder, {
      maxSnapshotBytes: 90,
      storageDir: evictSnapDir,
    });
    await assert.rejects(() => trackerReloaded.undoTo(snap1), /not available/u);
    assert.equal(
      readFileSync(join(evictFolder, "big.txt"), "utf8"),
      "2".repeat(40),
    );
    await trackerReloaded.undoTo(snap2);
    assert.equal(
      readFileSync(join(evictFolder, "big.txt"), "utf8"),
      "2".repeat(40),
    );
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

const sandboxTools = { skip: process.platform !== "linux" };
test(
  "the same rules hold for a project in the coding sandbox",
  sandboxTools,
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "teyrin-doc-sandbox-"));
    let stored: readonly CodeWorkspaceV1[] = [
      {
        baseBranch: "main",
        baseCommit: "a".repeat(40),
        checkpoints: [],
        createdAt: "2026-12-25T12:00:00.000Z",
        id: "sandboxed",
        name: "sandboxed",
        source: { kind: "clone", url: "https://github.com/acme/site" },
      } as unknown as CodeWorkspaceV1,
    ];
    const workspaces = new CodeWorkspaces(
      {
        ...noSandbox,
        async run(_id, script, options) {
          const done = spawnSync("bash", ["-c", script], {
            cwd: directory,
            ...(options?.input ? { input: options.input } : {}),
          });
          return {
            exitCode: done.status ?? 1,
            output: `${done.stdout}${done.stderr}`,
            timedOut: false,
            truncated: false,
          };
        },
      },
      { load: () => stored, save: (next) => (stored = next) },
      new HostGit(),
    );
    const save = (path: string, bytes = DOCX.bytes, owner = "chat_1") =>
      workspaces.saveDocument(
        "sandboxed",
        { bytes, extension: "docx", fileName: "Quote.docx", path },
        owner,
      );
    try {
      assert.equal((await save("out/quote.docx")).path, "out/quote.docx");
      assert.deepEqual(
        readFileSync(join(directory, "out/quote.docx")),
        DOCX.bytes,
      );
      assert.equal(
        (await save("out/quote.docx", Buffer.from("v2"))).replaced,
        true,
      );
      assert.equal(
        (await save("out/quote.docx", DOCX.bytes, "chat_2")).path,
        "out/quote (2).docx",
      );
      writeFileSync(join(directory, "out/quote.docx"), "by hand");
      assert.equal((await save("out/quote.docx")).path, "out/quote (3).docx");
      await assert.rejects(save("../x.docx"));
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  },
);

test("the document tools offer saveTo only while there is a folder to save in", async () => {
  const locator = {
    artifactId: "artifact_1",
    contentHash: "a".repeat(64),
    taskId: "task_1",
    versionId: "version_1",
  };
  const made = async () => ({
    artifactLocators: [locator],
    message: "Created the quote.",
  });
  const plans: unknown[] = [];
  const handlers: DocumentToolHandlersV1 = {
    create: async (plan) => {
      plans.push(plan);
      return made();
    },
    edit: made,
    priced: async (plan) => {
      plans.push(plan);
      return made();
    },
    programme: made,
    read: async () => undefined,
  };
  const plain = documentTools(handlers, 8_000);
  assert.equal(
    plain.some(({ name }) => name === "documents.save"),
    false,
  );
  assert.equal(JSON.stringify(plain).includes("saveTo"), false);

  const saves: unknown[] = [];
  const tools = documentTools(
    {
      ...handlers,
      folder: {
        made: (id) => (id === "missing" ? [] : [locator]),
        save: async (locators, saveTo) => {
          saves.push([locators.length, saveTo]);
          return saveTo === "bad" ? `${NOT_SAVED}: no.` : `Saved ${saveTo}.`;
        },
      },
    },
    8_000,
  );
  const call = (name: string, args: Record<string, string>) =>
    tools.find((tool) => tool.name === name)!.execute(args, undefined);

  const created = await call("documents.create", {
    kind: "document",
    saveTo: "quote.docx",
    title: "Quote",
  });
  assert.match(created.content, /^Saved quote\.docx\.\nCreated the quote\./u);
  assert.deepEqual(plans, [{ kind: "document", title: "Quote" }]);
  await call("documents.priced", { saveTo: "quote.docx" });
  assert.deepEqual(plans[1], { formats: ["docx"] });
  await call("documents.create", { kind: "document", title: "Quote" });
  assert.equal(saves.length, 2);

  const saved = await call("documents.save", { saveTo: "a.docx" });
  assert.equal(saved.status, "success");
  const refused = await call("documents.save", { saveTo: "bad" });
  assert.equal(refused.status, "error");
  const missing = await call("documents.save", {
    artifactId: "missing",
    saveTo: "a.docx",
  });
  assert.equal(missing.status, "error");
});

test("a project folder offers the document tools for a document, not for code about one", () => {
  for (const prompt of [
    "Create quote.docx in this folder for Mrs Patel",
    "Write a quote for Mrs Patel: 2 doors at £320 each",
    "Write a risk assessment for the roof work and save it here",
  ])
    assert.equal(wantsDocumentsInCoding(prompt), true, prompt);
  for (const prompt of [
    "Fix the login bug and run the tests",
    "Add an invoice component to src/invoices.tsx and update the tests",
  ])
    assert.equal(wantsDocumentsInCoding(prompt), false, prompt);
  const recent = [
    { content: "Write me a quote as a Word doc", role: "user" as const },
    { content: "Here is the quote (docx).", role: "assistant" as const },
  ];
  assert.equal(wantsDocumentsInCoding("Save it in this folder", recent), true);
  assert.deepEqual(
    filterActiveCodingSessionTools([{ name: "documents.save" }], {
      prompt: "Save it in this folder",
      recentMessages: recent,
    }).length,
    1,
  );
});

const session: AuthenticatedControlPlaneSessionV2 = {
  authenticatedAt: "2026-12-25T09:00:00.000Z",
  capabilities: [
    "chat.stream",
    "provider.configure",
    "artifact.create",
    "artifact.read",
  ],
  contractVersion: CONTROL_PLANE_SESSION_CONTRACT_VERSION,
  deviceId: "device_folder_docs",
  expiresAt: "2099-12-25T09:00:00.000Z",
  processInstanceId: "process_folder_docs",
  scope: {
    tenantId: "tenant_folder_docs",
    userId: "user_folder_docs",
    workspaceId: "workspace_folder_docs",
  },
  sessionId: "session_folder_docs",
  transport: "electron-ipc",
};

function reply(
  text: string,
  call?: { readonly args: object; readonly name: string },
): Response {
  const lines = [
    {
      choices: [
        {
          delta: call
            ? {
                role: "assistant",
                tool_calls: [
                  {
                    function: {
                      arguments: JSON.stringify(call.args),
                      name: call.name,
                    },
                    id: `call_${call.name}`,
                    index: 0,
                    type: "function",
                  },
                ],
              }
            : { content: text, role: "assistant" },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [{ delta: {}, finish_reason: call ? "tool_calls" : "stop" }],
    },
    {
      choices: [],
      usage: { completion_tokens: 8, prompt_tokens: 32, total_tokens: 40 },
    },
  ];
  return new Response(
    `${lines
      .map((line) => `data: ${JSON.stringify({ ...line, model: "m" })}\n\n`)
      .join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  );
}

test("a whole chat turn puts the document in the open folder, and look-only turns cannot", async () => {
  const directory = realpathSync(
    mkdtempSync(join(tmpdir(), "teyrin-doc-turn-")),
  );
  const folder = join(directory, "Jobs");
  const userData = join(directory, "data");
  mkdirSync(folder);
  mkdirSync(userData);
  const requests: { readonly body: string; readonly tools: string }[] = [];
  let next: { args: object; name: string } | undefined;
  const runtime = await FounderDesktopRuntime.create(
    userData,
    session,
    undefined,
    1,
    "project_folder_docs",
    {
      createBoundedProviderAdapter: ({ policy }) =>
        createBoundedProviderAdapter({
          fetchImplementation: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              readonly messages?: unknown;
              readonly tools?: unknown;
            };
            requests.push({
              body: JSON.stringify(body.messages ?? []),
              tools: JSON.stringify(body.tools ?? []),
            });
            const call = next;
            next = undefined;
            return reply("Done.", call);
          },
          policy,
        }),
      detectLocalClis: async () => [],
      discoverOllamaModels: async () => [],
      encryption: {
        decryptString: (buffer) => buffer.toString("utf8"),
        encryptString: (plain) => Buffer.from(plain, "utf8"),
        isEncryptionAvailable: () => true,
      },
      grantedProjectRoot: folder,
    },
  );
  try {
    await runtime.configureProvider("openai", "sk-test-openai-folder-123456");
    await runtime.setConfidentialCloudAccess({
      allowed: true,
      providerId: "openai",
    });
    const workspace = await runtime.openCodeFolder(folder);
    const conversationId = runtime.reserveAttachmentConversation();
    const ask = async (
      prompt: string,
      call: typeof next,
      chatMode: "ask" | "auto" | "plan" = "auto",
    ) => {
      requests.length = 0;
      next = call;
      const chat = {
        chatMode,
        codeWorkspaceId: workspace.id,
        conversationId,
        prompt,
        routeId: "openai" as const,
      };
      const execution = runtime.prepareChatExecution(chat);
      for await (const event of runtime.streamChat(chat, undefined, {
        approveWrite: async () => ({ alwaysAllow: false, approved: true }),
        execution,
      }))
        void event;
      return requests.at(-1)!.body;
    };
    const document = {
      blocks: [{ text: "2 doors at £320.00 each", type: "paragraph" }],
      kind: "document",
      title: "Quote for Mrs Patel",
    };

    const heard = await ask("Create quote.docx in this folder for Mrs Patel", {
      args: { ...document, saveTo: "quote.docx" },
      name: "documents__create",
    });
    assert.match(heard, /Saved in the project folder as/u);
    assert.equal(
      readFileSync(join(folder, "quote.docx")).subarray(0, 2).toString(),
      "PK",
    );

    // Asked for on a later message, the latest document is found by itself.
    await ask("Create a letter as a Word document", {
      args: { ...document, title: "Letter" },
      name: "documents__create",
    });
    assert.deepEqual(readdirSync(folder), ["quote.docx"]);
    await ask("Save it in this folder as letter.docx", {
      args: { saveTo: "letter.docx" },
      name: "documents__save",
    });
    assert.deepEqual(readdirSync(folder), ["letter.docx", "quote.docx"]);

    for (const mode of ["ask", "plan"] as const) {
      await ask(
        "Create other.docx in this folder",
        {
          args: { ...document, saveTo: "other.docx" },
          name: "documents__create",
        },
        mode,
      );
      assert.equal(requests[0]!.tools.includes("saveTo"), false, mode);
      assert.deepEqual(readdirSync(folder), ["letter.docx", "quote.docx"]);
    }
  } finally {
    runtime.close();
    rmSync(directory, { force: true, recursive: true });
  }
});
