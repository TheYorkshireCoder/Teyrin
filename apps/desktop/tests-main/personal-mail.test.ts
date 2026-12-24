import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import test from "node:test";

import type { ActionIntentV1 } from "@teyrin/contracts" with {
  "resolution-mode": "import",
};
import type { SecretEncryption } from "@teyrin/secret-broker" with {
  "resolution-mode": "import",
};

import {
  readMessage,
  redactMailSecret,
  searchMessages,
  sendMessage,
  verifyConnection,
  type PersonalMailClientOptionsV1,
} from "../src/main/personal-mail-client.js";
import {
  assertSafeMailHost,
  PERSONAL_MAIL_PRESETS_V1,
  PersonalMailStore,
  PersonalMailStoreError,
  type PersonalMailCredentialsV1,
} from "../src/main/personal-mail-store.js";
import { buildPersonalMailTools } from "../src/main/personal-mail-tools.js";
import {
  ToolWriteGate,
  type ActionLedgerV1,
  type ToolApprovalPreferencesV1,
} from "../src/main/tool-approval.js";

function createTestEncryption(available = true): SecretEncryption {
  // Reversible XOR obfuscation so tests verify zero plaintext on disk.
  const xorKey = 0x5a;
  return {
    available: () => available,
    decrypt(encrypted: Buffer): string {
      const out = Buffer.alloc(encrypted.length);
      for (let i = 0; i < encrypted.length; i += 1) {
        out[i] = encrypted[i]! ^ xorKey;
      }
      return out.toString("utf8");
    },
    encrypt(plaintext: string): Buffer {
      const raw = Buffer.from(plaintext, "utf8");
      const out = Buffer.alloc(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        out[i] = raw[i]! ^ xorKey;
      }
      return out;
    },
  };
}

function createTempDir(): string {
  return mkdtempSync(join(tmpdir(), "teyrin-personal-mail-"));
}

/** Creates an in-memory bidirectional Duplex pair for mock IMAP/SMTP servers. */
function createMockSocketPair(): {
  readonly client: Duplex;
  readonly server: Duplex;
} {
  const client = new Duplex({
    read() {
      // Push-driven by peer write.
    },
    write(chunk, _encoding, callback) {
      server.push(chunk);
      callback();
    },
    final(callback) {
      server.push(null);
      callback();
    },
  });
  const server = new Duplex({
    read() {
      // Push-driven by peer write.
    },
    write(chunk, _encoding, callback) {
      client.push(chunk);
      callback();
    },
    final(callback) {
      client.push(null);
      callback();
    },
  });
  return { client, server };
}

function attachLineHandler(
  socket: Duplex,
  onLine: (line: string) => void,
): void {
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    while (true) {
      const idx = buffer.indexOf("\n");
      if (idx < 0) break;
      const line = buffer.slice(0, idx).replace(/\r$/u, "");
      buffer = buffer.slice(idx + 1);
      onLine(line);
    }
  });
}

function createInMemoryLedger(): ActionLedgerV1 {
  const intents = new Map<string, ActionIntentV1>();
  const byKey = new Map<string, string>();
  let seq = 0;
  return {
    approve(actionId) {
      const current = intents.get(actionId)!;
      const next: ActionIntentV1 = { ...current, status: "approved" };
      intents.set(actionId, next);
      return next;
    },
    beginExecution(actionId) {
      const current = intents.get(actionId)!;
      const next: ActionIntentV1 = { ...current, status: "executing" };
      intents.set(actionId, next);
      return next;
    },
    cancel(actionId) {
      const current = intents.get(actionId)!;
      const next: ActionIntentV1 = { ...current, status: "cancelled" };
      intents.set(actionId, next);
      return next;
    },
    get(actionId) {
      return intents.get(actionId)!;
    },
    markReconciliationRequired(actionId) {
      const current = intents.get(actionId)!;
      const next: ActionIntentV1 = {
        ...current,
        status: "reconciliation_required",
      };
      intents.set(actionId, next);
      return next;
    },
    propose(draft, authority) {
      const existingId = byKey.get(draft.idempotencyKey);
      if (existingId) return intents.get(existingId)!;
      seq += 1;
      const actionId = `act_${seq}`;
      const intent: ActionIntentV1 = {
        actionId,
        contractVersion: "2026-08-14",
        createdAt: "2026-11-28T08:00:00.000Z",
        destinationLabel: draft.destinationLabel,
        deviceId: authority.deviceId,
        expiresAt: "2026-11-28T09:00:00.000Z",
        idempotencyFingerprint: draft.idempotencyKey,
        kind: draft.kind,
        payload: draft.payload,
        payloadHash: "0".repeat(64),
        policy: {
          decisionHash: "0".repeat(64),
          policyVersion: "1",
          reasonCode: "approval_required",
          requiresApproval: true,
          riskTier: 3,
        },
        preview: draft.preview,
        previewHash: "0".repeat(64),
        revision: 1,
        scope: authority.scope,
        sessionEpoch: authority.sessionEpoch,
        status: "awaiting_approval",
        taskId: draft.taskId,
        updatedAt: "2026-11-28T08:00:00.000Z",
      };
      byKey.set(draft.idempotencyKey, actionId);
      intents.set(actionId, intent);
      return intent;
    },
    verify(actionId) {
      const current = intents.get(actionId)!;
      const next: ActionIntentV1 = { ...current, status: "verified" };
      intents.set(actionId, next);
      return next;
    },
  };
}

test("multi-account encrypted store persists Gmail, Outlook.com, iCloud, Fastmail with zero plaintext on disk", async () => {
  const dir = createTempDir();
  try {
    const fixedNow = () => new Date("2026-11-28T08:30:00.000Z");
    const store = new PersonalMailStore({
      directory: dir,
      encryption: createTestEncryption(true),
      now: fixedNow,
    });

    assert.equal(store.list().length, 0);

    const gmail = store.addOrUpdate({
      email: "alice@gmail.com",
      label: "Personal Gmail",
      password: ["gmail", "app", "password", "secret", "1"].join("-"),
      provider: "gmail",
    });
    const outlook = store.addOrUpdate({
      email: "alice@outlook.com",
      label: "Personal Outlook",
      password: ["outlook", "password", "secret", "2"].join("-"),
      provider: "outlook_personal",
    });
    const icloud = store.addOrUpdate({
      email: "alice@icloud.com",
      label: "Apple iCloud",
      password: ["icloud", "app", "password", "secret", "3"].join("-"),
      provider: "icloud",
    });
    const fastmail = store.addOrUpdate({
      email: "alice@fastmail.com",
      label: "Fastmail Work",
      password: ["fastmail", "password", "secret", "4"].join("-"),
      provider: "fastmail",
    });

    // Presets applied accurately.
    assert.equal(gmail.imapHost, PERSONAL_MAIL_PRESETS_V1.gmail.imapHost);
    assert.equal(gmail.smtpPort, 465);
    assert.equal(
      outlook.imapHost,
      PERSONAL_MAIL_PRESETS_V1.outlook_personal.imapHost,
    );
    assert.equal(outlook.smtpHost, "smtp-mail.outlook.com");
    assert.equal(outlook.smtpPort, 587);
    assert.equal(icloud.imapHost, "imap.mail.me.com");
    assert.equal(fastmail.imapHost, "imap.fastmail.com");

    // Rule 1: public views NEVER include password.
    for (const acct of store.list()) {
      assert.equal("password" in acct, false);
      assert.equal(JSON.stringify(acct).includes("secret"), false);
    }

    // Zero plaintext on disk!
    const rawDisk = readFileSync(
      join(dir, "personal-mail-accounts.v1.enc"),
      "utf8",
    );
    assert.equal(rawDisk.includes("alice@gmail.com"), false);
    assert.equal(rawDisk.includes("gmail-app-password-secret-1"), false);
    assert.equal(rawDisk.includes("outlook-password-secret-2"), false);
    assert.equal(rawDisk.includes("icloud-app-password-secret-3"), false);

    // findAccount matches by id, email (case-insensitive), and label (case-insensitive).
    assert.equal(store.findAccount(gmail.id)?.id, gmail.id);
    assert.equal(store.findAccount("ALICE@OUTLOOK.COM")?.id, outlook.id);
    assert.equal(store.findAccount("apple icloud")?.id, icloud.id);
    assert.equal(store.findAccount("nonexistent"), undefined);

    // markVerified updates status and redacts password from error message.
    const verified = store.markVerified(gmail.id, true);
    assert.equal(verified?.status, "connected");
    assert.equal(verified?.lastVerifiedAt, "2026-11-28T08:30:00.000Z");

    const errored = store.markVerified(
      outlook.id,
      false,
      "Auth failed for outlook-password-secret-2",
    );
    assert.equal(errored?.status, "error");
    assert.equal(
      errored?.lastError?.includes("outlook-password-secret-2"),
      false,
    );
    assert.equal(errored?.lastError?.includes("[REDACTED]"), true);

    // withCredentials supplies password internally and redacts any thrown error.
    await assert.rejects(
      () =>
        store.withCredentials(icloud.id, async (creds) => {
          assert.equal(creds.password, "icloud-app-password-secret-3");
          throw new Error(`Rejected token ${creds.password}`);
        }),
      (err: Error) =>
        err.message.includes("[REDACTED]") &&
        !err.message.includes("icloud-app-password-secret-3"),
    );

    // remove deletes account cleanly.
    const remaining = store.remove(fastmail.id);
    assert.equal(remaining.length, 3);
    assert.equal(store.findAccount(fastmail.id), undefined);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("PersonalMailStore fails closed when OS encryption is unavailable", () => {
  const dir = createTempDir();
  try {
    assert.throws(
      () =>
        new PersonalMailStore({
          directory: dir,
          encryption: createTestEncryption(false),
        }),
      (err: unknown) =>
        err instanceof PersonalMailStoreError &&
        err.code === "secure_storage_unavailable",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("SSRF host validation blocks private, loopback, link-local, and numeric IP tricks", () => {
  const blocked = [
    "127.0.0.1",
    "127.255.0.1",
    "localhost",
    "mail.localhost",
    "169.254.169.254",
    "10.0.0.1",
    "192.168.1.50",
    "172.16.0.1",
    "172.31.255.254",
    "0.0.0.0",
    "::1",
    "[::1]",
    "fe80::1",
    "fc00::1",
    "::ffff:127.0.0.1",
    "2130706433",
    "0x7f000001",
    "0177.0.0.1",
    "printer.local",
    "metadata.internal",
  ];
  for (const host of blocked) {
    assert.throws(
      () => assertSafeMailHost(host),
      (err: unknown) =>
        err instanceof PersonalMailStoreError && err.code === "invalid_host",
      `Expected SSRF host to be blocked: ${host}`,
    );
  }

  assert.equal(assertSafeMailHost("IMAP.GMAIL.COM"), "imap.gmail.com");
  assert.equal(assertSafeMailHost("mail.example.org"), "mail.example.org");
  assert.equal(
    assertSafeMailHost("127.0.0.1", { allowPrivateHosts: true }),
    "127.0.0.1",
  );
});

test("IMAP verifyConnection, searchMessages, readMessage (MIME QP/Base64/HTML), and password redaction", async () => {
  const secretPassword = 'My"Super\\Secret!Pass99';
  const creds: PersonalMailCredentialsV1 = {
    accountId: "pmail_test1",
    email: "alice@example.org",
    imapHost: "imap.example.org",
    imapPort: 993,
    imapTls: true,
    label: "Example",
    password: secretPassword,
    provider: "imap",
    smtpHost: "smtp.example.org",
    smtpPort: 465,
    smtpTls: "tls",
    username: "alice@example.org",
  };

  const multipartMsg = [
    "From: Bob <bob@example.org>",
    "To: Alice <alice@example.org>",
    "Subject: =?UTF-8?B?UXVvdGUg4oCUIFVSR0VOVA==?=",
    "Date: Sat, 28 Nov 2026 08:00:00 +0000",
    "Message-ID: <msg-101@example.org>",
    'Content-Type: multipart/alternative; boundary="b1"',
    "",
    "--b1",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: quoted-printable",
    "",
    "Hello Alice,=0D=0APlease confirm the =E2=82=AC500 quote=2E",
    "--b1",
    "Content-Type: text/html; charset=UTF-8",
    "",
    "<p>HTML version</p>",
    "--b1--",
  ].join("\r\n");

  const htmlOnlyMsg = [
    "From: Store <news@shop.example.org>",
    "To: Alice <alice@example.org>",
    "Subject: Order Shipped",
    "Date: Sat, 28 Nov 2026 09:00:00 +0000",
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(
      "<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Shipped!</h1><p>Track &amp; trace #42</p></body></html>",
      "utf8",
    ).toString("base64"),
  ].join("\r\n");

  const seenCommands: string[] = [];

  const mockOptions: PersonalMailClientOptionsV1 = {
    connectTls() {
      const { client, server } = createMockSocketPair();
      queueMicrotask(() => {
        server.write("* OK [CAPABILITY IMAP4rev1] Mock IMAP ready\r\n");
      });
      attachLineHandler(server, (line) => {
        seenCommands.push(line);
        const spaceIdx = line.indexOf(" ");
        const tag = line.slice(0, spaceIdx);
        const cmd = line.slice(spaceIdx + 1);
        if (cmd.startsWith("LOGIN ")) {
          if (cmd.includes("WRONGPASS")) {
            server.write(
              `${tag} NO [AUTHENTICATIONFAILED] Bad credentials for ${cmd}\r\n`,
            );
          } else {
            server.write(`${tag} OK LOGIN completed\r\n`);
          }
          return;
        }
        if (cmd.startsWith("SELECT ")) {
          server.write("* 42 EXISTS\r\n");
          server.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
          return;
        }
        if (cmd.startsWith("UID SEARCH ")) {
          server.write("* SEARCH 101 102\r\n");
          server.write(`${tag} OK UID SEARCH completed\r\n`);
          return;
        }
        if (cmd.includes("BODY.PEEK[HEADER.FIELDS")) {
          const h1 =
            "From: Bob <bob@example.org>\r\nTo: Alice <alice@example.org>\r\nSubject: =?UTF-8?B?UXVvdGUg4oCUIFVSR0VOVA==?=\r\nDate: Sat, 28 Nov 2026 08:00:00 +0000\r\n\r\n";
          const h2 =
            "From: Store <news@shop.example.org>\r\nTo: Alice <alice@example.org>\r\nSubject: Order Shipped\r\nDate: Sat, 28 Nov 2026 09:00:00 +0000\r\n\r\n";
          server.write(
            `* 1 FETCH (UID 101 ENVELOPE () BODY[HEADER.FIELDS (FROM TO SUBJECT DATE)] {${Buffer.byteLength(h1)}}\r\n${h1})\r\n`,
          );
          server.write(
            `* 2 FETCH (UID 102 ENVELOPE () BODY[HEADER.FIELDS (FROM TO SUBJECT DATE)] {${Buffer.byteLength(h2)}}\r\n${h2})\r\n`,
          );
          server.write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        if (cmd.startsWith("UID FETCH 101 ")) {
          server.write(
            `* 1 FETCH (UID 101 BODY[] {${Buffer.byteLength(multipartMsg)}}\r\n${multipartMsg})\r\n`,
          );
          server.write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        if (cmd.startsWith("UID FETCH 102 ")) {
          server.write(
            `* 2 FETCH (UID 102 BODY[] {${Buffer.byteLength(htmlOnlyMsg)}}\r\n${htmlOnlyMsg})\r\n`,
          );
          server.write(`${tag} OK UID FETCH completed\r\n`);
          return;
        }
        if (cmd === "LOGOUT") {
          server.write("* BYE logging out\r\n");
          server.write(`${tag} OK LOGOUT completed\r\n`);
          server.end();
          return;
        }
        server.write(`${tag} BAD unknown command\r\n`);
      });
      return client;
    },
  };

  // 1. verifyConnection success
  const verified = await verifyConnection(creds, mockOptions);
  assert.deepEqual(verified, { messageCount: 42, ok: true });

  // 2. verifyConnection failure redacts password (including IMAP-escaped form!)
  const badCreds: PersonalMailCredentialsV1 = {
    ...creds,
    password: 'WRONGPASS"quoted',
  };
  const failed = await verifyConnection(badCreds, mockOptions);
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.error.includes("WRONGPASS"), false);
    assert.equal(failed.error.includes("[REDACTED]"), true);
  }

  // 3. searchMessages returns newest-first with RFC 2047 decoded subject
  const summaries = await searchMessages(
    creds,
    { limit: 10, query: "Quote" },
    mockOptions,
  );
  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]?.uid, 102);
  assert.equal(summaries[1]?.uid, 101);
  assert.equal(summaries[1]?.subject, "Quote — URGENT");

  // 4. readMessage decodes multipart/alternative quoted-printable text/plain
  const msg1 = await readMessage(creds, { uid: 101 }, mockOptions);
  assert.equal(msg1.subject, "Quote — URGENT");
  assert.equal(msg1.body, "Hello Alice,\r\nPlease confirm the €500 quote.");
  assert.equal(msg1.truncated, false);

  // 5. readMessage decodes base64 HTML-only fallback and strips script/style tags
  const msg2 = await readMessage(creds, { uid: 102 }, mockOptions);
  assert.equal(msg2.body.includes("alert(1)"), false);
  assert.equal(msg2.body.includes("color:red"), false);
  assert.equal(msg2.body.includes("Shipped!"), true);
  assert.equal(msg2.body.includes("Track & trace #42"), true);
  assert.equal(
    seenCommands.some((c) => c.includes("UID SEARCH TEXT")),
    true,
  );
});

test("SMTP sendMessage supports STARTTLS (587) & direct TLS (465), blocks plaintext AUTH and CRLF injection", async () => {
  const secretPass = "SmtpSecret#2026";
  const starttlsCreds: PersonalMailCredentialsV1 = {
    accountId: "pmail_smtp1",
    email: "alice@outlook.com",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapTls: true,
    label: "Outlook",
    password: secretPass,
    provider: "outlook_personal",
    smtpHost: "smtp-mail.outlook.com",
    smtpPort: 587,
    smtpTls: "starttls",
    username: "alice@outlook.com",
  };

  // 1. STARTTLS flow: upgrades to TLS BEFORE AUTH LOGIN
  let upgradedToTls = false;
  let receivedData = "";
  const starttlsOptions: PersonalMailClientOptionsV1 = {
    connectNet() {
      const { client, server } = createMockSocketPair();
      queueMicrotask(() => server.write("220 smtp-mail.outlook.com ESMTP\r\n"));
      attachLineHandler(server, (line) => {
        if (line.startsWith("EHLO")) {
          server.write("250-smtp-mail.outlook.com\r\n250 STARTTLS\r\n");
        } else if (line === "STARTTLS") {
          server.write("220 Ready to start TLS\r\n");
        } else if (line.startsWith("AUTH")) {
          assert.fail("Must NEVER send AUTH before STARTTLS upgrade!");
        }
      });
      return client;
    },
    upgradeTls() {
      upgradedToTls = true;
      const { client, server } = createMockSocketPair();
      let inData = false;
      let authStep = 0;
      attachLineHandler(server, (line) => {
        if (inData) {
          if (line === ".") {
            inData = false;
            server.write("250 2.0.0 OK queued\r\n");
          } else {
            receivedData += `${line}\n`;
          }
          return;
        }
        if (line.startsWith("EHLO")) {
          server.write("250-smtp-mail.outlook.com\r\n250 AUTH LOGIN\r\n");
        } else if (line === "AUTH LOGIN") {
          authStep = 1;
          server.write("334 VXNlcm5hbWU6\r\n");
        } else if (authStep === 1) {
          authStep = 2;
          server.write("334 UGFzc3dvcmQ6\r\n");
        } else if (authStep === 2) {
          authStep = 0;
          assert.equal(
            Buffer.from(line, "base64").toString("utf8"),
            secretPass,
          );
          server.write("235 2.7.0 Authentication successful\r\n");
        } else if (
          line.startsWith("MAIL FROM:") ||
          line.startsWith("RCPT TO:")
        ) {
          server.write("250 OK\r\n");
        } else if (line === "DATA") {
          inData = true;
          server.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (line === "QUIT") {
          server.write("221 Bye\r\n");
          server.end();
        }
      });
      return client;
    },
  };

  const sent = await sendMessage(
    starttlsCreds,
    {
      body: "Hello!\n.Leading dot line",
      cc: ["carol@example.org"],
      subject: "Quarterly Update",
      to: ["bob@example.org"],
    },
    starttlsOptions,
  );
  assert.equal(upgradedToTls, true);
  assert.equal(sent.accepted, true);
  assert.match(sent.messageId, /^<.+@outlook\.com>$/u);
  assert.equal(receivedData.includes("..Leading dot line"), true);
  assert.equal(receivedData.includes("Cc: carol@example.org"), true);

  // 2. Refuses plaintext AUTH when server omits STARTTLS
  await assert.rejects(
    () =>
      sendMessage(
        starttlsCreds,
        {
          body: "Test",
          subject: "Test",
          to: ["bob@example.org"],
        },
        {
          connectNet() {
            const { client, server } = createMockSocketPair();
            queueMicrotask(() => server.write("220 insecure.example.org\r\n"));
            attachLineHandler(server, (line) => {
              if (line.startsWith("EHLO")) {
                server.write("250-insecure.example.org\r\n250 AUTH PLAIN\r\n");
              } else if (line.startsWith("AUTH")) {
                assert.fail("Client sent AUTH over plaintext!");
              }
            });
            return client;
          },
        },
      ),
    /does not advertise STARTTLS/u,
  );

  // 3. Direct TLS (465) AUTH PLAIN & password redaction on error
  const tlsCreds: PersonalMailCredentialsV1 = {
    ...starttlsCreds,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: "tls",
  };
  await assert.rejects(
    () =>
      sendMessage(
        tlsCreds,
        {
          body: "Hi",
          subject: "Hi",
          to: ["bob@example.org"],
        },
        {
          connectTls() {
            const { client, server } = createMockSocketPair();
            queueMicrotask(() => server.write("220 smtp.gmail.com ESMTP\r\n"));
            attachLineHandler(server, (line) => {
              if (line.startsWith("EHLO")) {
                server.write("250-smtp.gmail.com\r\n250 AUTH PLAIN\r\n");
              } else if (line.startsWith("AUTH PLAIN ")) {
                const b64 = Buffer.from(secretPass, "utf8").toString("base64");
                server.write(`535 5.7.8 Auth failed ${secretPass} ${b64}\r\n`);
              }
            });
            return client;
          },
        },
      ),
    (err: Error) =>
      !err.message.includes(secretPass) &&
      !err.message.includes(
        Buffer.from(secretPass, "utf8").toString("base64"),
      ) &&
      err.message.includes("[REDACTED]"),
  );

  // 4. Blocks CR/LF header injection in to, cc, and subject
  await assert.rejects(
    () =>
      sendMessage(tlsCreds, {
        body: "Body",
        subject: "Hi\r\nBcc: attacker@evil.com",
        to: ["bob@example.org"],
      }),
    /Header injection rejected/u,
  );
  await assert.rejects(
    () =>
      sendMessage(tlsCreds, {
        body: "Body",
        subject: "Clean",
        to: ["bob@example.org\r\nBcc: evil@evil.com"],
      }),
    /Header injection rejected/u,
  );
  assert.equal(
    redactMailSecret(`secret=${secretPass}`, secretPass),
    "secret=[REDACTED]",
  );
});

test("personal mail chat tools: empty when unconfigured, multi-account fan-out, read, and ToolWriteGate send (decline / approve / always-allow)", async () => {
  const dir = createTempDir();
  try {
    const store = new PersonalMailStore({
      directory: dir,
      encryption: createTestEncryption(true),
    });

    const allowedTools = new Set<string>();
    const preferences: ToolApprovalPreferencesV1 = {
      allowAlways: (toolName) => {
        allowedTools.add(toolName);
      },
      isAlwaysAllowed: (toolName) => allowedTools.has(toolName),
    };

    const approvalPrompts: string[] = [];
    let nextDecision = { alwaysAllow: false, approved: false };
    const gate = new ToolWriteGate({
      approve: async (request) => {
        approvalPrompts.push(
          `${request.destination}|${request.fields.map((f) => `${f.label}=${f.value}`).join(";")}`,
        );
        return nextDecision;
      },
      authority: {
        deviceId: "dev_1",
        scope: {
          tenantId: "founder_local",
          userId: "founder",
          workspaceId: "founder_workspace",
        },
        sessionEpoch: 1,
      },
      ledger: createInMemoryLedger(),
      preferences,
      taskId: "task_mail_1",
    });

    // Zero overhead when unconfigured
    assert.deepEqual(buildPersonalMailTools({ gate, store }), []);

    // Add 2 accounts: Gmail + Outlook.com
    const gmail = store.addOrUpdate({
      email: "me@gmail.com",
      label: "Personal Gmail",
      password: "pw-gmail-secret",
      provider: "gmail",
    });
    const outlook = store.addOrUpdate({
      email: "me@outlook.com",
      label: "Personal Outlook",
      password: ["pw", "outlook", "secret"].join("-"),
      provider: "outlook_personal",
    });

    const sentCalls: Array<{
      from: string;
      subject: string;
      to: readonly string[];
    }> = [];
    const tools = buildPersonalMailTools({
      client: {
        async readMessage(creds, input) {
          return {
            body: `Full body for ${creds.email} uid ${input.uid}`,
            date: "2026-11-28T08:00:00Z",
            folder: input.folder ?? "INBOX",
            from: "sender@example.org",
            subject: "Invoice #99",
            to: creds.email,
            truncated: false,
            uid: input.uid,
          };
        },
        async searchMessages(creds) {
          return [
            {
              date: "2026-11-28T08:00:00Z",
              folder: "INBOX",
              from: `alerts@${creds.provider}.example`,
              snippet: `Match in ${creds.label}`,
              subject: `Update for ${creds.email}`,
              to: creds.email,
              uid: creds.accountId === gmail.id ? 501 : 602,
            },
          ];
        },
        async sendMessage(creds, input) {
          sentCalls.push({
            from: creds.email,
            subject: input.subject,
            to: input.to,
          });
          return {
            accepted: true,
            messageId: `<sent-${sentCalls.length}@${creds.email.split("@")[1]}>`,
          };
        },
      },
      gate,
      store,
    });

    assert.deepEqual(
      tools.map((t) => t.name),
      ["mail.list_accounts", "mail.search", "mail.read", "mail.send"],
    );

    // 1. mail.list_accounts
    const listRes = await tools[0]!.execute({}, undefined);
    assert.equal(listRes.classification, "confidential");
    assert.equal(
      listRes.content.includes("Personal Gmail <me@gmail.com>"),
      true,
    );
    assert.equal(
      listRes.content.includes("Personal Outlook <me@outlook.com>"),
      true,
    );
    assert.equal(listRes.content.includes("pw-gmail-secret"), false);

    // 2. mail.search across ALL connected accounts when `account` omitted
    const allSearchRes = await tools[1]!.execute(
      { query: "Update" },
      undefined,
    );
    assert.equal(allSearchRes.classification, "confidential");
    assert.equal(
      allSearchRes.content.includes("[Account: Personal Gmail <me@gmail.com>]"),
      true,
    );
    assert.equal(
      allSearchRes.content.includes(
        "[Account: Personal Outlook <me@outlook.com>]",
      ),
      true,
    );
    assert.equal(allSearchRes.citations?.length, 2);

    // 3. mail.search targeting one specific account by label
    const singleSearchRes = await tools[1]!.execute(
      { account: "Personal Outlook", query: "Update" },
      undefined,
    );
    assert.equal(
      singleSearchRes.content.includes("Personal Outlook <me@outlook.com>"),
      true,
    );
    assert.equal(
      singleSearchRes.content.includes("Personal Gmail <me@gmail.com>"),
      false,
    );

    // 4. mail.read
    const readRes = await tools[2]!.execute(
      { account: outlook.email, uid: 602 },
      undefined,
    );
    assert.equal(readRes.classification, "confidential");
    assert.equal(
      readRes.content.includes("Full body for me@outlook.com uid 602"),
      true,
    );
    assert.equal(readRes.citations?.length, 1);

    // 5. mail.send — declined
    nextDecision = { alwaysAllow: false, approved: false };
    const declinedRes = await tools[3]!.execute(
      {
        account: "Personal Gmail",
        body: "Hello from Teyrin",
        cc: ["cc@example.org"],
        subject: "Test Send",
        to: ["to@example.org"],
      },
      undefined,
      { toolCallId: "call_send_1" },
    );
    assert.equal(declinedRes.status, "error");
    assert.equal(sentCalls.length, 0);
    assert.equal(approvalPrompts.length, 1);
    assert.equal(
      approvalPrompts[0]!.includes(
        "From Account=Personal Gmail <me@gmail.com>",
      ),
      true,
    );
    assert.equal(approvalPrompts[0]!.includes("Cc=cc@example.org"), true);

    // 6. mail.send — approved with Always Allow
    nextDecision = { alwaysAllow: true, approved: true };
    const approvedRes = await tools[3]!.execute(
      {
        account: "Personal Gmail",
        body: "Hello again",
        subject: "Approved Send",
        to: ["to@example.org"],
      },
      undefined,
      { toolCallId: "call_send_2" },
    );
    assert.equal(approvedRes.status, "success");
    assert.equal(sentCalls.length, 1);
    assert.equal(approvalPrompts.length, 2);

    // 7. mail.send — second send skips approval prompt thanks to Always Allow!
    const alwaysAllowedRes = await tools[3]!.execute(
      {
        account: "Personal Outlook",
        body: "Follow-up",
        subject: "Always Allowed Send",
        to: ["to@example.org"],
      },
      undefined,
      { toolCallId: "call_send_3" },
    );
    assert.equal(alwaysAllowedRes.status, "success");
    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[1]?.from, "me@outlook.com");
    assert.equal(
      approvalPrompts.length,
      2,
      "Always Allow should bypass prompting the user again",
    );
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
