import { randomUUID } from "node:crypto";
import net from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";

import {
  assertSafeMailHost,
  redactSecretValue,
  type PersonalMailCredentialsV1,
} from "./personal-mail-store.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_MESSAGE_BYTES = 512 * 1024;
const MAX_SEARCH_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 15;

export interface PersonalMailClientOptionsV1 {
  readonly allowPrivateHosts?: boolean;
  readonly connectNet?: (options: {
    readonly host: string;
    readonly port: number;
  }) => Duplex;
  readonly connectTls?: (options: {
    readonly host: string;
    readonly port: number;
    readonly rejectUnauthorized: boolean;
    readonly servername: string;
  }) => Duplex;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly upgradeTls?: (options: {
    readonly host: string;
    readonly rejectUnauthorized: boolean;
    readonly servername: string;
    readonly socket: Duplex;
  }) => Duplex;
}

export type PersonalMailVerifyResultV1 =
  | { readonly messageCount: number; readonly ok: true }
  | { readonly error: string; readonly ok: false };

export interface PersonalMailSummaryV1 {
  readonly date: string;
  readonly folder: string;
  readonly from: string;
  readonly snippet: string;
  readonly subject: string;
  readonly to: string;
  readonly uid: number;
}

export interface PersonalMailMessageV1 {
  readonly body: string;
  readonly cc?: string;
  readonly date: string;
  readonly folder: string;
  readonly from: string;
  readonly messageId?: string;
  readonly subject: string;
  readonly to: string;
  readonly truncated: boolean;
  readonly uid: number;
}

export interface PersonalMailSendInputV1 {
  readonly body: string;
  readonly cc?: readonly string[];
  readonly subject: string;
  readonly to: readonly string[];
}

export interface PersonalMailSendResultV1 {
  readonly accepted: true;
  readonly messageId: string;
}

/** Redacts passwords (plain, base64, and IMAP-escaped) from error messages. */
export function redactMailSecret(text: string, secret?: string): string {
  if (!secret) return text;
  let result = redactSecretValue(text, secret);
  const imapEscaped = secret.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
  if (imapEscaped !== secret) {
    result = result.split(imapEscaped).join("[REDACTED]");
  }
  return result;
}

function sanitizeError(error: unknown, password: string): Error {
  const raw =
    error instanceof Error && error.message
      ? error.message
      : "Mail server operation failed.";
  const safe = redactMailSecret(raw, password).slice(0, 400);
  const next = new Error(safe);
  if (error instanceof Error) {
    next.name = error.name;
  }
  return next;
}

function defaultConnectTls(options: {
  readonly host: string;
  readonly port: number;
  readonly rejectUnauthorized: boolean;
  readonly servername: string;
}): Duplex {
  return tls.connect({
    host: options.host,
    port: options.port,
    rejectUnauthorized: options.rejectUnauthorized,
    servername: options.servername,
  });
}

function defaultConnectNet(options: {
  readonly host: string;
  readonly port: number;
}): Duplex {
  return net.connect({
    host: options.host,
    port: options.port,
  });
}

function defaultUpgradeTls(options: {
  readonly host: string;
  readonly rejectUnauthorized: boolean;
  readonly servername: string;
  readonly socket: Duplex;
}): Duplex {
  return tls.connect({
    rejectUnauthorized: options.rejectUnauthorized,
    servername: options.servername,
    socket: options.socket as net.Socket,
  });
}

function imapQuote(value: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error("IMAP argument contains invalid control characters.");
  }
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

function validateImapFolder(folder?: string): string {
  const value = (folder ?? "INBOX").trim();
  if (!value || value.length > 200 || /[\r\n\0]/u.test(value)) {
    throw new Error("Invalid IMAP folder name.");
  }
  return value;
}

class SocketLineReader {
  #buffer: Buffer = Buffer.alloc(0);
  #closed = false;
  #error: Error | undefined;
  #waiters: Array<() => void> = [];
  readonly #maxBufferBytes: number;
  readonly #onData: (chunk: Buffer) => void;
  readonly #onEnd: () => void;
  readonly #onError: (err: Error) => void;
  readonly #socket: Duplex;

  constructor(socket: Duplex, maxBufferBytes: number) {
    this.#socket = socket;
    this.#maxBufferBytes = maxBufferBytes;
    this.#onData = (chunk: Buffer) => {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (this.#buffer.length + next.length > this.#maxBufferBytes) {
        const remaining = Math.max(
          0,
          this.#maxBufferBytes - this.#buffer.length,
        );
        if (remaining > 0) {
          this.#buffer = Buffer.concat([
            this.#buffer,
            next.subarray(0, remaining),
          ]);
        }
        this.#error = new Error("Mail server response exceeded size limit.");
        this.#closed = true;
        this.#notify();
        return;
      }
      this.#buffer = Buffer.concat([this.#buffer, next]);
      this.#notify();
    };
    this.#onEnd = () => {
      this.#closed = true;
      this.#notify();
    };
    this.#onError = (err: Error) => {
      this.#error = err;
      this.#closed = true;
      this.#notify();
    };
    socket.on("data", this.#onData);
    socket.on("end", this.#onEnd);
    socket.on("close", this.#onEnd);
    socket.on("error", this.#onError);
  }

  detach(): void {
    this.#socket.off("data", this.#onData);
    this.#socket.off("end", this.#onEnd);
    this.#socket.off("close", this.#onEnd);
    this.#socket.off("error", this.#onError);
  }

  async readLine(deadlineMs: number, signal?: AbortSignal): Promise<string> {
    while (true) {
      const nlIndex = this.#buffer.indexOf(0x0a);
      if (nlIndex >= 0) {
        const lineBuf = this.#buffer.subarray(0, nlIndex);
        this.#buffer = this.#buffer.subarray(nlIndex + 1);
        const trimmed =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
            ? lineBuf.subarray(0, lineBuf.length - 1)
            : lineBuf;
        return trimmed.toString("latin1");
      }
      if (this.#error) throw this.#error;
      if (this.#closed) {
        throw new Error("Connection closed unexpectedly by mail server.");
      }
      await this.#waitForData(deadlineMs, signal);
    }
  }

  async readBytes(
    count: number,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (count > this.#maxBufferBytes) {
      throw new Error("Mail server literal exceeded maximum allowed size.");
    }
    while (this.#buffer.length < count) {
      if (this.#error) throw this.#error;
      if (this.#closed) {
        throw new Error("Connection closed while reading mail data.");
      }
      await this.#waitForData(deadlineMs, signal);
    }
    const slice = Buffer.from(this.#buffer.subarray(0, count));
    this.#buffer = this.#buffer.subarray(count);
    return slice;
  }

  #notify(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  #waitForData(deadlineMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Mail operation aborted."));
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(new Error("Mail server operation timed out."));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const wake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Mail operation aborted."));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Mail server operation timed out."));
      }, remainingMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#waiters.push(wake);
    });
  }
}

interface ImapResponseLine {
  readonly line: string;
  readonly literals: readonly Buffer[];
}

interface ImapCommandResult {
  readonly status: "OK" | "NO" | "BAD";
  readonly statusLine: string;
  readonly untagged: readonly ImapResponseLine[];
}

class ImapClientSession {
  readonly #deadlineMs: number;
  readonly #reader: SocketLineReader;
  readonly #signal: AbortSignal | undefined;
  readonly #socket: Duplex;
  #tagCounter = 0;

  constructor(
    socket: Duplex,
    timeoutMs: number,
    maxBytes: number,
    signal?: AbortSignal,
  ) {
    this.#socket = socket;
    this.#deadlineMs = Date.now() + timeoutMs;
    this.#reader = new SocketLineReader(socket, maxBytes);
    this.#signal = signal;
  }

  async readGreeting(): Promise<string> {
    const greeting = await this.#reader.readLine(
      this.#deadlineMs,
      this.#signal,
    );
    if (!greeting.startsWith("* OK") && !greeting.startsWith("* PREAUTH")) {
      throw new Error(`Unexpected IMAP greeting: ${greeting.slice(0, 120)}`);
    }
    return greeting;
  }

  async command(cmd: string): Promise<ImapCommandResult> {
    this.#tagCounter += 1;
    const tag = `A${String(this.#tagCounter).padStart(3, "0")}`;
    await this.#write(`${tag} ${cmd}\r\n`);
    const untagged: ImapResponseLine[] = [];

    while (true) {
      let line = await this.#reader.readLine(this.#deadlineMs, this.#signal);
      const literals: Buffer[] = [];
      let literalMatch = /\{(\d+)\}$/u.exec(line);
      while (literalMatch) {
        const literalLength = Number(literalMatch[1]);
        const data = await this.#reader.readBytes(
          literalLength,
          this.#deadlineMs,
          this.#signal,
        );
        literals.push(data);
        const continuation = await this.#reader.readLine(
          this.#deadlineMs,
          this.#signal,
        );
        line = `${line}\n${continuation}`;
        literalMatch = /\{(\d+)\}$/u.exec(continuation);
      }

      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        const statusWord = rest.split(" ", 1)[0]?.toUpperCase();
        if (
          statusWord === "OK" ||
          statusWord === "NO" ||
          statusWord === "BAD"
        ) {
          return {
            status: statusWord,
            statusLine: rest,
            untagged,
          };
        }
        throw new Error(
          `Malformed IMAP completion line: ${rest.slice(0, 120)}`,
        );
      }
      untagged.push({ line, literals });
    }
  }

  async logout(): Promise<void> {
    try {
      await this.command("LOGOUT");
    } catch {
      // Ignore logout failures on already-closing sockets.
    } finally {
      this.close();
    }
  }

  close(): void {
    this.#reader.detach();
    if (!this.#socket.destroyed) {
      this.#socket.destroy();
    }
  }

  #write(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#socket.write(data, "utf8", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
}

async function openImapSession(
  creds: PersonalMailCredentialsV1,
  options: PersonalMailClientOptionsV1 | undefined,
  maxBytes: number,
): Promise<ImapClientSession> {
  const host = assertSafeMailHost(creds.imapHost, {
    allowPrivateHosts: options?.allowPrivateHosts ?? false,
  });
  if (!creds.imapTls) {
    throw new Error("Plaintext IMAP is not permitted; TLS is required.");
  }
  const connectTls = options?.connectTls ?? defaultConnectTls;
  const socket = connectTls({
    host,
    port: creds.imapPort,
    rejectUnauthorized: true,
    servername: host,
  });
  const session = new ImapClientSession(
    socket,
    options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxBytes,
    options?.signal,
  );
  try {
    await session.readGreeting();
    const login = await session.command(
      `LOGIN ${imapQuote(creds.username)} ${imapQuote(creds.password)}`,
    );
    if (login.status !== "OK") {
      throw new Error(`IMAP login failed: ${login.statusLine}`);
    }
    return session;
  } catch (error) {
    session.close();
    throw error;
  }
}

/** Verifies IMAPS connectivity, authentication, and INBOX access. */
export async function verifyConnection(
  creds: PersonalMailCredentialsV1,
  options?: PersonalMailClientOptionsV1,
): Promise<PersonalMailVerifyResultV1> {
  let session: ImapClientSession | undefined;
  try {
    session = await openImapSession(creds, options, 128 * 1024);
    const select = await session.command("SELECT INBOX");
    if (select.status !== "OK") {
      throw new Error(`Failed to select INBOX: ${select.statusLine}`);
    }
    let messageCount = 0;
    for (const item of select.untagged) {
      const match = /^\*\s+(\d+)\s+EXISTS\b/iu.exec(item.line);
      if (match) {
        messageCount = Number(match[1]);
      }
    }
    await session.logout();
    return { messageCount, ok: true };
  } catch (error) {
    session?.close();
    return {
      error: sanitizeError(error, creds.password).message,
      ok: false,
    };
  }
}

/** Searches a mailbox over IMAPS and returns the newest matching summaries. */
export async function searchMessages(
  creds: PersonalMailCredentialsV1,
  input: {
    readonly folder?: string;
    readonly limit?: number;
    readonly query?: string;
  },
  options?: PersonalMailClientOptionsV1,
): Promise<readonly PersonalMailSummaryV1[]> {
  let session: ImapClientSession | undefined;
  try {
    const folder = validateImapFolder(input.folder);
    const limit = Math.min(
      MAX_SEARCH_LIMIT,
      Math.max(1, Math.trunc(input.limit ?? DEFAULT_SEARCH_LIMIT)),
    );
    session = await openImapSession(creds, options, 2 * 1024 * 1024);
    const select = await session.command(`SELECT ${imapQuote(folder)}`);
    if (select.status !== "OK") {
      throw new Error(
        `Failed to select folder ${folder}: ${select.statusLine}`,
      );
    }

    const query = input.query?.trim() ?? "";
    let searchCmd = "UID SEARCH ALL";
    if (query) {
      const sanitizedQuery = query.replace(/[\r\n\0]+/gu, " ").trim();
      const isAscii = /^[\x20-\x7e]+$/u.test(sanitizedQuery);
      searchCmd = isAscii
        ? `UID SEARCH TEXT ${imapQuote(sanitizedQuery)}`
        : `UID SEARCH CHARSET UTF-8 TEXT ${imapQuote(sanitizedQuery)}`;
    }
    const search = await session.command(searchCmd);
    if (search.status !== "OK") {
      throw new Error(`IMAP search failed: ${search.statusLine}`);
    }

    const uids: number[] = [];
    for (const item of search.untagged) {
      const match = /^\*\s+SEARCH(?:\s+(.*))?$/iu.exec(item.line);
      if (match && match[1]) {
        for (const token of match[1].trim().split(/\s+/u)) {
          const parsed = Number(token);
          if (Number.isSafeInteger(parsed) && parsed > 0) {
            uids.push(parsed);
          }
        }
      }
    }

    if (uids.length === 0) {
      await session.logout();
      return [];
    }

    const newestUids = [...new Set(uids)].sort((a, b) => b - a).slice(0, limit);

    const fetch = await session.command(
      `UID FETCH ${newestUids.join(",")} (UID ENVELOPE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE)])`,
    );
    if (fetch.status !== "OK") {
      throw new Error(`IMAP header fetch failed: ${fetch.statusLine}`);
    }

    const summaries: PersonalMailSummaryV1[] = [];
    for (const item of fetch.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(item.line)) continue;
      const uidMatch = /\bUID\s+(\d+)\b/iu.exec(item.line);
      const uid = uidMatch ? Number(uidMatch[1]) : 0;
      if (!uid) continue;

      const headerBuf = item.literals[0];
      const headers = headerBuf
        ? parseHeaders(headerBuf.toString("latin1"))
        : new Map<string, string>();
      const from = decodeHeaderValue(headers.get("from") ?? "");
      const to = decodeHeaderValue(headers.get("to") ?? "");
      const subject = decodeHeaderValue(
        headers.get("subject") ?? "(no subject)",
      );
      const date = decodeHeaderValue(headers.get("date") ?? "");
      const snippet = `${subject}${from ? ` — ${from}` : ""}`.slice(0, 200);

      summaries.push({
        date,
        folder,
        from,
        snippet,
        subject,
        to,
        uid,
      });
    }

    summaries.sort((a, b) => b.uid - a.uid);
    await session.logout();
    return summaries;
  } catch (error) {
    session?.close();
    throw sanitizeError(error, creds.password);
  }
}

/** Fetches a single message over IMAPS (bounded to 512 KB) and decodes MIME text. */
export async function readMessage(
  creds: PersonalMailCredentialsV1,
  input: { readonly folder?: string; readonly uid: number },
  options?: PersonalMailClientOptionsV1,
): Promise<PersonalMailMessageV1> {
  if (!Number.isSafeInteger(input.uid) || input.uid <= 0) {
    throw new Error("Message UID must be a positive integer.");
  }
  let session: ImapClientSession | undefined;
  try {
    const folder = validateImapFolder(input.folder);
    session = await openImapSession(
      creds,
      options,
      MAX_MESSAGE_BYTES + 64 * 1024,
    );
    const select = await session.command(`SELECT ${imapQuote(folder)}`);
    if (select.status !== "OK") {
      throw new Error(
        `Failed to select folder ${folder}: ${select.statusLine}`,
      );
    }

    const fetch = await session.command(
      `UID FETCH ${input.uid} (UID BODY.PEEK[])`,
    );
    if (fetch.status !== "OK") {
      throw new Error(`IMAP fetch failed: ${fetch.statusLine}`);
    }

    let rawMessage: Buffer | undefined;
    for (const item of fetch.untagged) {
      if (!/^\*\s+\d+\s+FETCH\b/iu.test(item.line)) continue;
      if (item.literals.length > 0) {
        rawMessage = item.literals[0];
        break;
      }
    }
    await session.logout();

    if (!rawMessage) {
      throw new Error(`Message UID ${input.uid} was not found in ${folder}.`);
    }

    const truncated = rawMessage.length > MAX_MESSAGE_BYTES;
    const bounded = truncated
      ? rawMessage.subarray(0, MAX_MESSAGE_BYTES)
      : rawMessage;
    const parsed = parseMimeMessage(bounded);

    return {
      body: parsed.body,
      ...(parsed.cc ? { cc: parsed.cc } : {}),
      date: parsed.date,
      folder,
      from: parsed.from,
      ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
      subject: parsed.subject,
      to: parsed.to,
      truncated,
      uid: input.uid,
    };
  } catch (error) {
    session?.close();
    throw sanitizeError(error, creds.password);
  }
}

class SmtpClientSession {
  readonly #deadlineMs: number;
  #reader: SocketLineReader;
  readonly #signal: AbortSignal | undefined;
  #socket: Duplex;

  constructor(socket: Duplex, timeoutMs: number, signal?: AbortSignal) {
    this.#socket = socket;
    this.#deadlineMs = Date.now() + timeoutMs;
    this.#reader = new SocketLineReader(socket, 256 * 1024);
    this.#signal = signal;
  }

  get socket(): Duplex {
    return this.#socket;
  }

  replaceSocket(nextSocket: Duplex): void {
    this.#reader.detach();
    this.#socket = nextSocket;
    this.#reader = new SocketLineReader(nextSocket, 256 * 1024);
  }

  async readResponse(): Promise<{
    readonly code: number;
    readonly lines: readonly string[];
  }> {
    const lines: string[] = [];
    while (true) {
      const line = await this.#reader.readLine(this.#deadlineMs, this.#signal);
      lines.push(line);
      const match = /^(\d{3})([ -])(.*)$/u.exec(line);
      if (!match) {
        throw new Error(`Malformed SMTP response: ${line.slice(0, 120)}`);
      }
      if (match[2] === " ") {
        return { code: Number(match[1]), lines };
      }
    }
  }

  async command(
    cmd: string,
    expectedCodes: readonly number[],
  ): Promise<{ readonly code: number; readonly lines: readonly string[] }> {
    await this.writeRaw(`${cmd}\r\n`);
    const response = await this.readResponse();
    if (!expectedCodes.includes(response.code)) {
      throw new Error(
        `SMTP error (${response.code}): ${response.lines.join(" | ").slice(0, 200)}`,
      );
    }
    return response;
  }

  writeRaw(data: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#socket.write(data, "utf8", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  close(): void {
    this.#reader.detach();
    if (!this.#socket.destroyed) {
      this.#socket.destroy();
    }
  }
}

function assertNoHeaderInjection(value: string, fieldName: string): string {
  if (/[\r\n\0]/u.test(value)) {
    throw new Error(
      `Header injection rejected: ${fieldName} cannot contain CR, LF, or NUL characters.`,
    );
  }
  return value.trim();
}

function extractEnvelopeAddress(raw: string, fieldName: string): string {
  const clean = assertNoHeaderInjection(raw, fieldName);
  const angleMatch = /<([^<>\s]+@[^<>\s]+)>/u.exec(clean);
  const address = (angleMatch ? angleMatch[1]! : clean).trim();
  if (!/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/u.test(address)) {
    throw new Error(`Invalid email address in ${fieldName}: ${clean}`);
  }
  return address;
}

/** Sends an RFC 5322 email over SMTPS (465) or STARTTLS (587). */
export async function sendMessage(
  creds: PersonalMailCredentialsV1,
  input: PersonalMailSendInputV1,
  options?: PersonalMailClientOptionsV1,
): Promise<PersonalMailSendResultV1> {
  const host = assertSafeMailHost(creds.smtpHost, {
    allowPrivateHosts: options?.allowPrivateHosts ?? false,
  });
  const fromAddress = extractEnvelopeAddress(creds.email, "From");
  if (!Array.isArray(input.to) || input.to.length === 0) {
    throw new Error("At least one recipient is required in 'to'.");
  }
  const toHeaders = input.to.map((addr) => assertNoHeaderInjection(addr, "To"));
  const toEnvelope = toHeaders.map((addr) =>
    extractEnvelopeAddress(addr, "To"),
  );
  const ccHeaders = (input.cc ?? []).map((addr) =>
    assertNoHeaderInjection(addr, "Cc"),
  );
  const ccEnvelope = ccHeaders.map((addr) =>
    extractEnvelopeAddress(addr, "Cc"),
  );
  const subject = assertNoHeaderInjection(input.subject, "Subject");
  if (!subject) {
    throw new Error("Email subject is required.");
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let session: SmtpClientSession | undefined;
  try {
    let ehloLines: readonly string[];

    if (creds.smtpTls === "tls") {
      const connectTls = options?.connectTls ?? defaultConnectTls;
      const socket = connectTls({
        host,
        port: creds.smtpPort,
        rejectUnauthorized: true,
        servername: host,
      });
      session = new SmtpClientSession(socket, timeoutMs, options?.signal);
      const greeting = await session.readResponse();
      if (greeting.code !== 220) {
        throw new Error(`Unexpected SMTP greeting (${greeting.code}).`);
      }
      ehloLines = (await session.command("EHLO teyrin.local", [250])).lines;
    } else {
      const connectNet = options?.connectNet ?? defaultConnectNet;
      const plainSocket = connectNet({
        host,
        port: creds.smtpPort,
      });
      session = new SmtpClientSession(plainSocket, timeoutMs, options?.signal);
      const greeting = await session.readResponse();
      if (greeting.code !== 220) {
        throw new Error(`Unexpected SMTP greeting (${greeting.code}).`);
      }
      const initialEhlo = await session.command("EHLO teyrin.local", [250]);
      const supportsStartTls = initialEhlo.lines.some((line) =>
        /\bSTARTTLS\b/iu.test(line),
      );
      if (!supportsStartTls) {
        throw new Error(
          "SMTP server does not advertise STARTTLS; refusing to authenticate over plaintext.",
        );
      }
      await session.command("STARTTLS", [220]);
      const upgradeTls = options?.upgradeTls ?? defaultUpgradeTls;
      const tlsSocket = upgradeTls({
        host,
        rejectUnauthorized: true,
        servername: host,
        socket: session.socket,
      });
      session.replaceSocket(tlsSocket);
      ehloLines = (await session.command("EHLO teyrin.local", [250])).lines;
    }

    // Authenticate ONLY after TLS is established.
    const authLine = ehloLines.find((line) => /\bAUTH\b/iu.test(line)) ?? "";
    const supportsPlain = /\bPLAIN\b/iu.test(authLine);
    const supportsLogin = /\bLOGIN\b/iu.test(authLine);

    if (supportsPlain || !supportsLogin) {
      const token = Buffer.from(
        `\0${creds.username}\0${creds.password}`,
        "utf8",
      ).toString("base64");
      await session.command(`AUTH PLAIN ${token}`, [235]);
    } else {
      await session.command("AUTH LOGIN", [334]);
      await session.command(
        Buffer.from(creds.username, "utf8").toString("base64"),
        [334],
      );
      await session.command(
        Buffer.from(creds.password, "utf8").toString("base64"),
        [235],
      );
    }

    await session.command(`MAIL FROM:<${fromAddress}>`, [250]);
    for (const rcpt of [...toEnvelope, ...ccEnvelope]) {
      await session.command(`RCPT TO:<${rcpt}>`, [250, 251]);
    }
    await session.command("DATA", [354]);

    const domain = fromAddress.split("@")[1] || "teyrin.local";
    const messageId = `<${randomUUID()}@${domain}>`;
    const normalizedBody = input.body
      .replace(/\r\n/gu, "\n")
      .replace(/\r/gu, "\n")
      .split("\n")
      .map((line) => (line.startsWith(".") ? `.${line}` : line))
      .join("\r\n");

    const headers = [
      `Message-ID: ${messageId}`,
      `Date: ${new Date().toUTCString()}`,
      `From: ${fromAddress}`,
      `To: ${toHeaders.join(", ")}`,
      ...(ccHeaders.length > 0 ? [`Cc: ${ccHeaders.join(", ")}`] : []),
      `Subject: ${encodeHeaderIfNeeded(subject)}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: 8bit",
    ];
    const rfc5322 = `${headers.join("\r\n")}\r\n\r\n${normalizedBody}\r\n.\r\n`;
    await session.writeRaw(rfc5322);
    const dataResp = await session.readResponse();
    if (dataResp.code !== 250) {
      throw new Error(
        `SMTP DATA rejected (${dataResp.code}): ${dataResp.lines.join(" | ").slice(0, 200)}`,
      );
    }
    try {
      await session.command("QUIT", [221]);
    } catch {
      // Ignore QUIT errors after message acceptance.
    }
    session.close();
    return { accepted: true, messageId };
  } catch (error) {
    session?.close();
    throw sanitizeError(error, creds.password);
  }
}

function encodeHeaderIfNeeded(value: string): string {
  if (/^[\x20-\x7e]*$/u.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

// ---------------------------------------------------------------------------
// MIME & RFC 5322 parsing helpers
// ---------------------------------------------------------------------------

function parseHeaders(rawHeaderBlock: string): Map<string, string> {
  const headers = new Map<string, string>();
  const lines = rawHeaderBlock.replace(/\r\n/gu, "\n").split("\n");
  let currentKey = "";
  let currentVal = "";

  const flush = () => {
    if (!currentKey) return;
    const existing = headers.get(currentKey);
    headers.set(
      currentKey,
      existing ? `${existing}, ${currentVal.trim()}` : currentVal.trim(),
    );
  };

  for (const line of lines) {
    if (!line) continue;
    if (/^[ \t]/u.test(line) && currentKey) {
      currentVal += ` ${line.trim()}`;
      continue;
    }
    flush();
    const colon = line.indexOf(":");
    if (colon <= 0) {
      currentKey = "";
      currentVal = "";
      continue;
    }
    currentKey = line.slice(0, colon).trim().toLowerCase();
    currentVal = line.slice(colon + 1).trim();
  }
  flush();
  return headers;
}

/** Decodes RFC 2047 encoded words (=?charset?B?...?= and =?charset?Q?...?=). */
export function decodeHeaderValue(value: string): string {
  if (!value.includes("=?")) return value;
  return value.replace(
    /=\?([^?]+)\?([BQ])\?([^?]+)\?=/giu,
    (_full, charset: string, encoding: string, text: string) => {
      try {
        const bytes =
          encoding.toUpperCase() === "B"
            ? Buffer.from(text, "base64")
            : decodeQuotedPrintableBytes(text.replace(/_/gu, " "));
        return decodeBytesWithCharset(bytes, charset);
      } catch {
        return text;
      }
    },
  );
}

export function decodeQuotedPrintableBytes(input: string): Buffer {
  const unfolded = input.replace(/=\r?\n/gu, "");
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i]!;
    if (ch === "=" && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/u.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(unfolded.charCodeAt(i) & 0xff);
  }
  return Buffer.from(out);
}

function decodeBytesWithCharset(bytes: Buffer, charset?: string): string {
  const normalized = (charset ?? "utf-8")
    .trim()
    .replace(/^["']|["']$/gu, "")
    .toLowerCase();
  try {
    return new TextDecoder(normalized).decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

function splitHeaderAndBody(raw: Buffer): {
  readonly body: Buffer;
  readonly headerText: string;
} {
  const crlfcrlf = raw.indexOf("\r\n\r\n");
  if (crlfcrlf >= 0) {
    return {
      body: raw.subarray(crlfcrlf + 4),
      headerText: raw.subarray(0, crlfcrlf).toString("latin1"),
    };
  }
  const lflf = raw.indexOf("\n\n");
  if (lflf >= 0) {
    return {
      body: raw.subarray(lflf + 2),
      headerText: raw.subarray(0, lflf).toString("latin1"),
    };
  }
  return {
    body: Buffer.alloc(0),
    headerText: raw.toString("latin1"),
  };
}

function parseContentType(raw?: string): {
  readonly boundary?: string;
  readonly charset?: string;
  readonly mimeType: string;
} {
  if (!raw) return { mimeType: "text/plain" };
  const parts = raw.split(";");
  const mimeType = (parts[0] ?? "text/plain").trim().toLowerCase();
  let boundary: string | undefined;
  let charset: string | undefined;
  for (const param of parts.slice(1)) {
    const eq = param.indexOf("=");
    if (eq <= 0) continue;
    const key = param.slice(0, eq).trim().toLowerCase();
    const val = param
      .slice(eq + 1)
      .trim()
      .replace(/^"|"$/gu, "");
    if (key === "boundary") boundary = val;
    if (key === "charset") charset = val;
  }
  return {
    ...(boundary ? { boundary } : {}),
    ...(charset ? { charset } : {}),
    mimeType,
  };
}

function decodeTransferEncoding(
  body: Buffer,
  encoding: string | undefined,
  charset: string | undefined,
): string {
  const enc = (encoding ?? "7bit").trim().toLowerCase();
  let decodedBytes: Buffer;
  if (enc === "base64") {
    const cleaned = body.toString("latin1").replace(/\s+/gu, "");
    decodedBytes = Buffer.from(cleaned, "base64");
  } else if (enc === "quoted-printable") {
    decodedBytes = decodeQuotedPrintableBytes(body.toString("latin1"));
  } else {
    decodedBytes = body;
  }
  return decodeBytesWithCharset(decodedBytes, charset);
}

function stripHtml(html: string): string {
  return html
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, " ")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6])>/giu, "\n")
    .replace(/<[^>]+>/gu, "")
    .replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">")
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function extractBodyFromMime(
  headers: Map<string, string>,
  body: Buffer,
  depth = 0,
): { readonly html?: string; readonly text?: string } {
  if (depth > 6) return {};
  const ct = parseContentType(headers.get("content-type"));
  if (ct.mimeType.startsWith("multipart/") && ct.boundary) {
    const rawStr = body.toString("latin1");
    const delimiter = `--${ct.boundary}`;
    const segments = rawStr.split(delimiter).slice(1);
    let foundText: string | undefined;
    let foundHtml: string | undefined;
    for (const segment of segments) {
      if (segment.startsWith("--")) break;
      const trimmed = segment.replace(/^\r?\n/u, "");
      const partBuf = Buffer.from(trimmed, "latin1");
      const split = splitHeaderAndBody(partBuf);
      const partHeaders = parseHeaders(split.headerText);
      const extracted = extractBodyFromMime(partHeaders, split.body, depth + 1);
      if (!foundText && extracted.text) foundText = extracted.text;
      if (!foundHtml && extracted.html) foundHtml = extracted.html;
    }
    return {
      ...(foundHtml ? { html: foundHtml } : {}),
      ...(foundText ? { text: foundText } : {}),
    };
  }

  const decoded = decodeTransferEncoding(
    body,
    headers.get("content-transfer-encoding"),
    ct.charset,
  );
  if (ct.mimeType === "text/html") {
    return { html: stripHtml(decoded) };
  }
  if (ct.mimeType.startsWith("text/")) {
    return { text: decoded.trim() };
  }
  return {};
}

function parseMimeMessage(raw: Buffer): {
  readonly body: string;
  readonly cc?: string;
  readonly date: string;
  readonly from: string;
  readonly messageId?: string;
  readonly subject: string;
  readonly to: string;
} {
  const { body, headerText } = splitHeaderAndBody(raw);
  const headers = parseHeaders(headerText);
  const extracted = extractBodyFromMime(headers, body);
  const cc = headers.get("cc");
  const messageId = headers.get("message-id");
  return {
    body: extracted.text ?? extracted.html ?? "",
    ...(cc ? { cc: decodeHeaderValue(cc) } : {}),
    date: decodeHeaderValue(headers.get("date") ?? ""),
    from: decodeHeaderValue(headers.get("from") ?? ""),
    ...(messageId ? { messageId } : {}),
    subject: decodeHeaderValue(headers.get("subject") ?? "(no subject)"),
    to: decodeHeaderValue(headers.get("to") ?? ""),
  };
}
