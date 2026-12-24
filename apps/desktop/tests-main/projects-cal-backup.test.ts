import assert from "node:assert/strict";
import {
  createCipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { SecretEncryption } from "@teyrin/secret-broker" with {
  "resolution-mode": "import",
};

import {
  assertSafeCalendarUrl,
  PersonalCalendarStore,
  PersonalCalendarStoreError,
} from "../src/main/personal-calendar-store.js";
import {
  buildPersonalCalendarTools,
  detectCalendarConflicts,
  parseIcsEvents,
} from "../src/main/personal-calendar-tools.js";
import { buildProjectLinkedTools } from "../src/main/project-linked-tools.js";
import {
  assertSafeLocalPath,
  ProjectSettingsStore,
  ProjectSettingsStoreError,
} from "../src/main/project-settings-store.js";
import {
  createEncryptedBackup,
  inspectEncryptedBackup,
  restoreEncryptedBackup,
  VaultBackupError,
} from "../src/main/vault-backup.js";

function makeMockEncryption(available = true): SecretEncryption {
  return {
    available: () => available,
    decrypt: (ciphertext: Buffer) => {
      const raw = ciphertext.toString("utf8");
      if (!raw.startsWith("ENC:")) {
        throw new Error("Invalid ciphertext");
      }
      return Buffer.from(raw.slice(4), "base64").toString("utf8");
    },
    encrypt: (plaintext: string) =>
      Buffer.from(
        `ENC:${Buffer.from(plaintext, "utf8").toString("base64")}`,
        "utf8",
      ),
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("ProjectSettingsStore & buildProjectLinkedTools", () => {
  it("persists project instructions, default model, and linked mail account", () => {
    const dir = makeTempDir("teyrin-proj-settings-");
    try {
      const filePath = join(dir, "project-settings.json");
      const store = new ProjectSettingsStore({ filePath });

      const empty = store.get("proj_1");
      assert.equal(empty.instructions, "");
      assert.equal(empty.linkedFolders.length, 0);

      const saved = store.save("proj_1", {
        instructions: "Always reply in UK English and use GBP.",
        linkedMailAccountId: "pmail_work",
        preferredModelId: "anthropic:claude-sonnet-4-6",
        preferredRouteId: "chat",
      });
      assert.equal(
        saved.instructions,
        "Always reply in UK English and use GBP.",
      );
      assert.equal(saved.preferredModelId, "anthropic:claude-sonnet-4-6");
      assert.equal(saved.preferredRouteId, "chat");
      assert.equal(saved.linkedMailAccountId, "pmail_work");

      // Reload from disk.
      const reloaded = new ProjectSettingsStore({ filePath }).get("proj_1");
      assert.equal(reloaded.instructions, saved.instructions);
      assert.equal(reloaded.linkedMailAccountId, "pmail_work");

      // Clear optional fields.
      const cleared = store.save("proj_1", {
        linkedMailAccountId: null,
        preferredModelId: null,
      });
      assert.equal(cleared.linkedMailAccountId, undefined);
      assert.equal(cleared.preferredModelId, undefined);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("rejects relative traversal and system roots when linking folders", () => {
    const dir = makeTempDir("teyrin-proj-roots-");
    try {
      const store = new ProjectSettingsStore({
        filePath: join(dir, "settings.json"),
      });

      assert.throws(
        () => store.addLinkedFolder("proj_1", { path: "relative/folder" }),
        (err: unknown) =>
          err instanceof ProjectSettingsStoreError &&
          err.code === "invalid_path",
      );

      assert.throws(
        () =>
          store.addLinkedFolder("proj_1", {
            path: `${dir}/../escape`,
          }),
        (err: unknown) =>
          err instanceof ProjectSettingsStoreError &&
          err.code === "invalid_path",
      );

      const sysRoot = process.platform === "win32" ? "C:\\Windows" : "/etc";
      assert.throws(
        () => store.addLinkedFolder("proj_1", { path: sysRoot }),
        (err: unknown) =>
          err instanceof ProjectSettingsStoreError &&
          err.code === "system_root_rejected",
      );
      if (process.platform === "darwin") {
        // /etc is a link to /private/etc on macOS: the real path is refused too.
        assert.throws(
          () => store.addLinkedFolder("proj_1", { path: "/private/etc" }),
          (err: unknown) =>
            err instanceof ProjectSettingsStoreError &&
            err.code === "system_root_rejected",
        );
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("returns [] when no links exist, lists bounded files excluding secrets, and enforces realpath containment on read", async () => {
    const dir = makeTempDir("teyrin-proj-tools-");
    try {
      const store = new ProjectSettingsStore({
        filePath: join(dir, "settings.json"),
      });

      assert.deepEqual(
        buildProjectLinkedTools({ projectId: "proj_1", store }),
        [],
      );

      const docsDir = join(dir, "docs");
      const outsideDir = join(dir, "outside");
      mkdirSync(join(docsDir, ".git"), { recursive: true });
      mkdirSync(join(docsDir, "node_modules", "pkg"), { recursive: true });
      mkdirSync(join(docsDir, "sub"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      writeFileSync(
        join(docsDir, "readme.md"),
        "# Project Notes\nGBP 42",
        "utf8",
      );
      writeFileSync(join(docsDir, "sub", "plan.txt"), "Milestone 1", "utf8");
      writeFileSync(join(docsDir, ".env"), "SECRET_KEY=topsecret", "utf8");
      writeFileSync(
        join(docsDir, "private.pem"),
        "-----BEGIN KEY-----",
        "utf8",
      );
      writeFileSync(join(docsDir, "cert.key"), "KEYDATA", "utf8");
      writeFileSync(
        join(docsDir, ".git", "HEAD"),
        "ref: refs/heads/main",
        "utf8",
      );
      writeFileSync(
        join(docsDir, "node_modules", "pkg", "index.js"),
        "module.exports = 1;",
        "utf8",
      );
      const outsideSecret = join(outsideDir, "secret.txt");
      writeFileSync(outsideSecret, "OUTSIDE_SECRET_DATA", "utf8");

      const singleFile = join(dir, "budget.csv");
      writeFileSync(singleFile, "item,gbp\nservers,120\n", "utf8");

      let symlinkCreated = false;
      try {
        symlinkSync(outsideSecret, join(docsDir, "escape-link.txt"));
        symlinkCreated = true;
      } catch {
        // On Windows without Developer Mode/elevation, file symlinks may return EPERM.
      }

      const afterFolder = store.addLinkedFolder("proj_1", {
        label: "Docs",
        path: docsDir,
      });
      const afterFile = store.addLinkedFile("proj_1", {
        label: "Budget",
        path: singleFile,
      });
      const folderId = afterFolder.linkedFolders[0]!.id;
      const fileId = afterFile.linkedFiles[0]!.id;

      const tools = buildProjectLinkedTools({ projectId: "proj_1", store });
      assert.equal(tools.length, 2);
      const listTool = tools.find((t) => t.name === "project.list_linked")!;
      const readTool = tools.find((t) => t.name === "project.read_linked")!;
      assert.equal(listTool.effectClass, "read");
      assert.equal(readTool.effectClass, "read");

      const signal = new AbortController().signal;

      const listRes = await listTool.execute({}, signal);
      assert.equal(listRes.status, "success");
      assert.equal(listRes.classification, "confidential");
      assert.match(listRes.content, /readme\.md/u);
      assert.match(listRes.content, /sub\/plan\.txt/u);
      assert.match(listRes.content, /Budget/u);
      assert.doesNotMatch(listRes.content, /\.env/u);
      assert.doesNotMatch(listRes.content, /private\.pem/u);
      assert.doesNotMatch(listRes.content, /cert\.key/u);
      assert.doesNotMatch(listRes.content, /node_modules/u);
      const workingFolderTools = buildProjectLinkedTools({
        projectId: "proj-with-only-working-folder",
        store,
        workingFolder: {
          id: "ws_0123456789ab",
          label: "Working folder",
          addedAt: "2026-12-01T00:00:00Z",
          path: afterFolder.linkedFolders[0]!.path,
        },
      });
      const workingRead = await workingFolderTools
        .find((tool) => tool.name === "project.read_linked")!
        .execute(
          { link_id: "ws_0123456789ab", relative_path: "readme.md" },
          signal,
        );
      assert.equal(workingRead.status, "success");
      assert.equal(workingRead.classification, "confidential");
      assert.doesNotMatch(listRes.content, /\.git/u);
      assert.doesNotMatch(listRes.content, /escape-link\.txt/u);

      // Read a normal file inside the linked folder.
      const readRes = await readTool.execute(
        {
          link_id: folderId,
          relative_path: "sub/plan.txt",
        },
        signal,
      );
      assert.equal(readRes.status, "success");
      assert.match(readRes.content, /Milestone 1/u);

      // Read the linked individual file.
      const readSingle = await readTool.execute({ link_id: fileId }, signal);
      assert.equal(readSingle.status, "success");
      assert.match(readSingle.content, /servers,120/u);

      // Reject path traversal.
      await assert.rejects(
        () =>
          readTool.execute(
            {
              link_id: folderId,
              relative_path: "../outside/secret.txt",
            },
            signal,
          ),
        /traversal|unsafe|escaping/iu,
      );

      // Reject .env / secret files.
      await assert.rejects(
        () =>
          readTool.execute(
            {
              link_id: folderId,
              relative_path: ".env",
            },
            signal,
          ),
        /secret/iu,
      );
      await assert.rejects(
        () =>
          readTool.execute(
            {
              link_id: folderId,
              relative_path: "private.pem",
            },
            signal,
          ),
        /secret/iu,
      );

      // Reject symlink escaping the granted folder (when OS allows symlink creation).
      if (symlinkCreated) {
        await assert.rejects(
          () =>
            readTool.execute(
              {
                link_id: folderId,
                relative_path: "escape-link.txt",
              },
              signal,
            ),
          /symlink|escaping/iu,
        );
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("canonicalises linked paths with native realpath and refuses linked files swapped with symlinks", async () => {
    const dir = makeTempDir("teyrin-proj-canonical-");
    try {
      const store = new ProjectSettingsStore({
        filePath: join(dir, "settings.json"),
      });
      const linkedFile = join(dir, "notes.txt");
      const otherFile = join(dir, "other.txt");
      writeFileSync(linkedFile, "ORIGINAL_NOTES", "utf8");
      writeFileSync(otherFile, "OTHER_SENSITIVE_DATA", "utf8");

      const canonicalDir = assertSafeLocalPath(dir, "directory");
      const canonicalFile = assertSafeLocalPath(linkedFile, "file");
      assert.equal(canonicalDir, realpathSync.native(dir));
      assert.equal(canonicalFile, realpathSync.native(linkedFile));
      assert.equal(canonicalFile, await realpath(linkedFile));

      const afterFile = store.addLinkedFile("proj_canonical", {
        label: "Notes",
        path: linkedFile,
      });
      const fileId = afterFile.linkedFiles[0]!.id;
      assert.equal(afterFile.linkedFiles[0]!.path, await realpath(linkedFile));

      const tools = buildProjectLinkedTools({
        projectId: "proj_canonical",
        store,
      });
      const readTool = tools.find((t) => t.name === "project.read_linked")!;
      const signal = new AbortController().signal;

      const beforeSwap = await readTool.execute({ link_id: fileId }, signal);
      assert.equal(beforeSwap.status, "success");
      assert.match(beforeSwap.content, /ORIGINAL_NOTES/u);

      // Swap the linked file with a symlink pointing elsewhere and ensure read fails closed.
      unlinkSync(linkedFile);
      let swappedWithSymlink = false;
      try {
        symlinkSync(otherFile, linkedFile);
        swappedWithSymlink = true;
      } catch {
        // On Windows without Developer Mode/elevation, file symlinks may return EPERM.
      }
      if (swappedWithSymlink) {
        await assert.rejects(
          () => readTool.execute({ link_id: fileId }, signal),
          /resolved path changed|symbolic link/iu,
        );
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe("PersonalCalendarStore, ICS Parser & buildPersonalCalendarTools", () => {
  it("fails closed without encryption, enforces SSRF rules, and hides private URLs & passwords (Rule 1)", async () => {
    const dir = makeTempDir("teyrin-cal-store-");
    try {
      assert.throws(
        () =>
          new PersonalCalendarStore({
            directory: dir,
            encryption: makeMockEncryption(false),
          }),
        (err: unknown) =>
          err instanceof PersonalCalendarStoreError &&
          err.code === "secure_storage_unavailable",
      );

      // SSRF checks
      assert.throws(
        () => assertSafeCalendarUrl("http://calendar.google.com/feed.ics"),
        /HTTPS/u,
      );
      assert.throws(
        () => assertSafeCalendarUrl("https://localhost/cal.ics"),
        /private or loopback/u,
      );
      assert.throws(
        () => assertSafeCalendarUrl("https://127.0.0.1/cal.ics"),
        /private or loopback/u,
      );
      assert.throws(
        () => assertSafeCalendarUrl("https://169.254.169.254/latest/meta-data"),
        /private or loopback/u,
      );
      assert.throws(
        () => assertSafeCalendarUrl("https://10.0.0.5/cal.ics"),
        /private or loopback/u,
      );
      assert.throws(
        () => assertSafeCalendarUrl("https://[::1]/cal.ics"),
        /private or loopback/u,
      );

      const store = new PersonalCalendarStore({
        directory: dir,
        encryption: makeMockEncryption(true),
      });
      const secretUrl =
        "https://calendar.google.com/calendar/ical/private-token-xyz987/basic.ics";
      const secretPassword = ["super", "secret", "caldav", "pass"].join("-");
      const created = store.addOrUpdate({
        color: "#2563eb",
        email: "alex@example.com",
        label: "Personal Google",
        password: secretPassword,
        provider: "google_ics",
        url: secretUrl,
        username: "alex@example.com",
      });

      // Rule 1: Public view must never expose raw URL or password.
      const serializedView = JSON.stringify(created);
      assert.doesNotMatch(serializedView, /private-token-xyz987/u);
      assert.doesNotMatch(serializedView, /super-secret-caldav-pass/u);
      assert.equal("url" in created, false);
      assert.equal("password" in created, false);

      // File on disk must be encrypted (not plaintext URL or password).
      const onDisk = readFileSync(
        join(dir, "personal-calendars.v1.enc"),
        "utf8",
      );
      assert.doesNotMatch(onDisk, /private-token-xyz987/u);
      assert.doesNotMatch(onDisk, /super-secret-caldav-pass/u);

      // Errors from withCredentials must redact both URL and password.
      await assert.rejects(
        () =>
          store.withCredentials(created.id, async (creds) => {
            throw new Error(
              `Failed fetching ${creds.url} with pass ${creds.password}`,
            );
          }),
        (err: unknown) => {
          assert(err instanceof Error);
          assert.doesNotMatch(err.message, /private-token-xyz987/u);
          assert.doesNotMatch(err.message, /super-secret-caldav-pass/u);
          assert.match(err.message, /\[REDACTED\]/u);
          return true;
        },
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("parses folded ICS lines, DAILY/WEEKLY RRULEs, merges multiple calendars, and flags conflicts", async () => {
    const workIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:standup-1",
      "SUMMARY:Daily Stand",
      " up",
      "DTSTART:20260504T090000Z",
      "DTEND:20260504T093000Z",
      "RRULE:FREQ=DAILY;COUNT=3",
      "LOCATION:Zoom Room A",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:weekly-sync",
      "SUMMARY:Product Review",
      "DTSTART:20260504T140000Z",
      "DTEND:20260504T150000Z",
      "RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=2",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const personalIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:dentist-1",
      "SUMMARY:Dentist Appointment",
      "DTSTART:20260504T091500Z",
      "DTEND:20260504T100000Z",
      "LOCATION:High Street Dental",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    // Verify direct parser on folded SUMMARY + DAILY & WEEKLY RRULEs.
    const parsedWork = parseIcsEvents(workIcs, {
      calendarLabel: "Work",
      rangeEnd: "2026-05-10",
      rangeStart: "2026-05-04",
    });
    assert.equal(parsedWork.length, 5); // 3 daily standups + 2 weekly product reviews
    assert.equal(parsedWork[0]!.summary, "Daily Standup");
    assert.equal(parsedWork[0]!.location, "Zoom Room A");

    const dir = makeTempDir("teyrin-cal-tools-");
    try {
      const store = new PersonalCalendarStore({
        directory: dir,
        encryption: makeMockEncryption(true),
      });

      assert.deepEqual(buildPersonalCalendarTools({ store }), []);

      store.addOrUpdate({
        label: "Work Outlook",
        provider: "outlook_ics",
        url: "https://outlook.office365.com/owa/calendar/work-secret/reachcalendar.ics",
      });
      store.addOrUpdate({
        label: "Personal iCloud",
        provider: "icloud_caldav",
        url: "https://caldav.icloud.com/12345/calendars/home.ics",
      });

      const mockFetch = (async (input: string | URL | Request) => {
        const url = String(input);
        const body = url.includes("outlook") ? workIcs : personalIcs;
        return new Response(body, {
          headers: { "content-type": "text/calendar" },
          status: 200,
        });
      }) as typeof fetch;

      const tools = buildPersonalCalendarTools({
        fetchImplementation: mockFetch,
        store,
      });
      assert.equal(tools.length, 2);

      const signal = new AbortController().signal;

      const listAcctTool = tools.find(
        (t) => t.name === "calendar.list_accounts",
      )!;
      const acctRes = await listAcctTool.execute({}, signal);
      assert.equal(acctRes.status, "success");
      assert.match(acctRes.content, /Work Outlook/u);
      assert.match(acctRes.content, /Personal iCloud/u);
      assert.doesNotMatch(acctRes.content, /work-secret/u);

      const listEventsTool = tools.find(
        (t) => t.name === "calendar.list_all_events",
      )!;
      const eventsRes = await listEventsTool.execute(
        {
          end_date: "2026-05-06",
          start_date: "2026-05-04",
        },
        signal,
      );
      assert.equal(eventsRes.status, "success");
      assert.match(eventsRes.content, /\[Calendar: Work Outlook\]/u);
      assert.match(eventsRes.content, /\[Calendar: Personal iCloud\]/u);
      assert.match(eventsRes.content, /\[CONFLICT\]/u);
      assert.match(eventsRes.content, /Conflicts detected \(1\)/u);
      assert.match(eventsRes.content, /Dentist Appointment/u);

      // Verify conflict detection directly.
      const combined = [
        ...parsedWork,
        ...parseIcsEvents(personalIcs, { calendarLabel: "Personal" }),
      ];
      const conflicts = detectCalendarConflicts(combined);
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.first.summary, "Daily Standup");
      assert.equal(conflicts[0]!.second.summary, "Dentist Appointment");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

describe("Encrypted Vault Backup & Restore", () => {
  it("creates an encrypted backup excluding secret-broker by default, inspects, rejects wrong passphrase, and restores with safety backup", () => {
    const root = makeTempDir("teyrin-vault-backup-");
    try {
      const dataDir = join(root, "vault-data");
      mkdirSync(join(dataDir, "skills"), { recursive: true });
      mkdirSync(join(dataDir, "secret-broker"), { recursive: true });

      writeFileSync(
        join(dataDir, "founder-state.sqlite"),
        "SQLITE_MOCK_CONTENT_V1",
        "utf8",
      );
      writeFileSync(
        join(dataDir, "project-settings.json"),
        JSON.stringify({
          version: 1,
          projects: { p1: { instructions: "UK" } },
        }),
        "utf8",
      );
      writeFileSync(
        join(dataDir, "skills", "briefing.md"),
        "# Daily Briefing Skill",
        "utf8",
      );
      // Secret-broker file must be excluded unless includeSecrets: true!
      writeFileSync(
        join(dataDir, "secret-broker", "api-keys.enc"),
        "TOP_SECRET_API_KEYS",
        "utf8",
      );

      const backupPath = join(root, "teyrin-2026.teyrin-backup");

      // Short passphrase must fail.
      assert.throws(
        () =>
          createEncryptedBackup({
            dataDir,
            outputPath: backupPath,
            passphrase: "short",
          }),
        (err: unknown) =>
          err instanceof VaultBackupError && err.code === "invalid_passphrase",
      );

      const created = createEncryptedBackup({
        appVersion: "1.2.3",
        dataDir,
        outputPath: backupPath,
        passphrase: "correct-horse-battery-staple",
      });
      assert.equal(created.fileCount, 3);
      assert.equal(existsSync(backupPath), true);

      // Ciphertext on disk must not contain plaintext vault content.
      const rawBackup = readFileSync(backupPath, "utf8");
      assert.doesNotMatch(rawBackup, /SQLITE_MOCK_CONTENT_V1/u);
      assert.doesNotMatch(rawBackup, /TOP_SECRET_API_KEYS/u);

      // Inspect with correct passphrase.
      const inspected = inspectEncryptedBackup({
        inputPath: backupPath,
        passphrase: "correct-horse-battery-staple",
      });
      assert.equal(inspected.valid, true);
      assert.equal(inspected.appVersion, "1.2.3");
      assert.equal(inspected.fileCount, 3);
      assert.equal(
        inspected.files.some((f) => f.relativePath.includes("secret-broker")),
        false,
      );

      // Inspect with wrong passphrase must fail.
      assert.throws(
        () =>
          inspectEncryptedBackup({
            inputPath: backupPath,
            passphrase: "wrong-passphrase-1234",
          }),
        (err: unknown) =>
          err instanceof VaultBackupError && err.code === "decryption_failed",
      );

      // Create backup with includeSecrets: true and verify secret-broker is included.
      const withSecretsPath = join(root, "with-secrets.teyrin-backup");
      const withSecrets = createEncryptedBackup({
        dataDir,
        includeSecrets: true,
        outputPath: withSecretsPath,
        passphrase: "correct-horse-battery-staple",
      });
      assert.equal(withSecrets.fileCount, 4);

      // Modify live dataDir, then restore and verify safety backup + restored files.
      writeFileSync(
        join(dataDir, "founder-state.sqlite"),
        "CORRUPTED_NEW_STATE",
        "utf8",
      );
      const restored = restoreEncryptedBackup({
        dataDir,
        inputPath: backupPath,
        passphrase: "correct-horse-battery-staple",
      });
      assert.equal(restored.restoredCount, 3);
      assert.equal(existsSync(restored.safetyBackupDir), true);
      assert.equal(
        readFileSync(
          join(restored.safetyBackupDir, "founder-state.sqlite"),
          "utf8",
        ),
        "CORRUPTED_NEW_STATE",
      );
      assert.equal(
        readFileSync(join(dataDir, "founder-state.sqlite"), "utf8"),
        "SQLITE_MOCK_CONTENT_V1",
      );
      assert.equal(
        readFileSync(join(dataDir, "skills", "briefing.md"), "utf8"),
        "# Daily Briefing Skill",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("rejects path traversal entries inside a crafted encrypted archive", () => {
    const root = makeTempDir("teyrin-vault-traversal-");
    try {
      const evilContent = Buffer.from("pwned", "utf8");
      const evilSha = createHash("sha256").update(evilContent).digest("hex");
      const relPath = "../escaped.txt";
      const manifestSha256 = createHash("sha256")
        .update(`${relPath}\0${evilContent.byteLength}\0${evilSha}`, "utf8")
        .digest("hex");

      const payload = {
        appVersion: "1.0.0",
        createdAt: new Date().toISOString(),
        files: [
          {
            contentBase64: evilContent.toString("base64"),
            relativePath: relPath,
            sha256: evilSha,
            sizeBytes: evilContent.byteLength,
          },
        ],
        includeSecrets: false,
        manifestSha256,
        version: 1,
      };

      const passphrase = "valid-passphrase-123";
      const salt = randomBytes(32);
      const iv = randomBytes(12);
      const key = scryptSync(passphrase, salt, 32, { N: 16384, p: 1, r: 8 });
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const ct = Buffer.concat([
        cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
        cipher.final(),
      ]);
      const archivePath = join(root, "evil.teyrin-backup");
      writeFileSync(
        archivePath,
        JSON.stringify({
          authTagBase64: cipher.getAuthTag().toString("base64"),
          cipher: "aes-256-gcm",
          ciphertextBase64: ct.toString("base64"),
          ivBase64: iv.toString("base64"),
          kdf: "scrypt",
          kdfParams: { N: 16384, keyLen: 32, p: 1, r: 8 },
          magic: "TEYRIN_VAULT_BACKUP_V1",
          saltBase64: salt.toString("base64"),
          version: 1,
        }),
        "utf8",
      );

      assert.throws(
        () =>
          restoreEncryptedBackup({
            dataDir: join(root, "target"),
            inputPath: archivePath,
            passphrase,
          }),
        (err: unknown) =>
          err instanceof VaultBackupError && err.code === "invalid_path",
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});
