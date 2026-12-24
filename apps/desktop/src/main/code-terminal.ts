import { randomBytes } from "node:crypto";

import {
  assertWorkspaceId,
  PTY_SHELL_SCRIPT,
  type CodeSandboxV1,
  type SandboxProcessHandleV1,
} from "./code-sandbox.js";

/*
 * Manages per-workspace live terminal streams, persistent interactive PTY
 * shells, and bounded background processes (dev servers, watchers) inside
 * the coding sandbox's isolated namespace.
 */

export const DEFAULT_TERMINAL_BUFFER_BYTES = 256 * 1024;
export const DEFAULT_PROCESS_OUTPUT_BYTES = 64 * 1024;
export const MAX_SHELL_WRITE_BYTES = 16 * 1024;
export const MAX_PROCESSES_PER_WORKSPACE = 4;
export const MAX_TOTAL_PROCESSES = 8;
const MAX_COMMAND_CHARS = 8_000;
const MAX_HISTORY_PROCESSES = 64;

export type TerminalSourceV1 = "shell" | "command" | "process";
export type TerminalStreamV1 = "stdout" | "stderr";
export type BackgroundProcessStatusV1 = "running" | "exited" | "stopped";
export type TerminalEventKindV1 = "output" | "shell_exited" | "process_exited";

export interface TerminalEventV1 {
  readonly kind?: TerminalEventKindV1;
  readonly workspaceId: string;
  readonly source: TerminalSourceV1;
  readonly processId?: string;
  readonly label?: string;
  readonly stream: TerminalStreamV1;
  readonly chunk: string;
  readonly exitCode?: number;
  readonly status?: BackgroundProcessStatusV1;
  readonly at: string;
}

export interface TerminalStatusEventV1 {
  readonly kind: "shell_exited" | "process_exited";
  readonly workspaceId: string;
  readonly processId?: string;
  readonly label?: string;
  readonly exitCode?: number;
  readonly status?: BackgroundProcessStatusV1;
  readonly at: string;
}

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[PX^_][\s\S]*?\u001b\\|\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[()#][0-9A-Za-z]|\u001b[@-Z\\-_]/gu;

/** Strips ANSI/VT100 CSI, OSC, DCS, SGR, and bracketed-paste escape sequences cleanly. */
export function stripAnsi(text: string): string {
  if (!text) return "";
  return text.replace(ANSI_ESCAPE_RE, "");
}

export interface BackgroundProcessInfoV1 {
  readonly id: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly label: string;
  readonly status: BackgroundProcessStatusV1;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly exitCode?: number;
  readonly network: boolean;
}

export interface CodeTerminalManagerOptionsV1 {
  readonly maxBufferBytes?: number;
  readonly maxProcessOutputBytes?: number;
  readonly maxProcessesPerWorkspace?: number;
  readonly maxTotalProcesses?: number;
  readonly now?: () => Date;
}

export class CodeTerminalError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CodeTerminalError";
  }
}

/** Bounded UTF-8 tail buffer that evicts oldest bytes on valid UTF-8 boundaries. */
export class BoundedTextBuffer {
  #chunks: Buffer[] = [];
  #bytes = 0;

  public constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (!text || this.maxBytes <= 0) return;
    const encoded = Buffer.from(text, "utf8");
    if (encoded.byteLength >= this.maxBytes) {
      const sliced = sliceUtf8Tail(encoded, this.maxBytes);
      this.#chunks = [sliced];
      this.#bytes = sliced.byteLength;
      return;
    }
    this.#chunks.push(encoded);
    this.#bytes += encoded.byteLength;
    while (this.#bytes > this.maxBytes && this.#chunks.length > 0) {
      const overflow = this.#bytes - this.maxBytes;
      const head = this.#chunks[0]!;
      if (head.byteLength <= overflow) {
        this.#chunks.shift();
        this.#bytes -= head.byteLength;
      } else {
        const trimmed = sliceUtf8Tail(head, head.byteLength - overflow);
        this.#chunks[0] = trimmed;
        this.#bytes -= head.byteLength - trimmed.byteLength;
        break;
      }
    }
  }

  text(): string {
    if (this.#chunks.length === 0) return "";
    return Buffer.concat(this.#chunks).toString("utf8");
  }

  get byteLength(): number {
    return this.#bytes;
  }

  clear(): void {
    this.#chunks = [];
    this.#bytes = 0;
  }
}

function sliceUtf8Tail(buffer: Buffer, maxBytes: number): Buffer {
  if (buffer.byteLength <= maxBytes) return buffer;
  let start = buffer.byteLength - maxBytes;
  // Advance past any UTF-8 continuation bytes (10xxxxxx) so we never split a code point.
  while (start < buffer.byteLength && (buffer[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buffer.subarray(start);
}

interface ActiveShell {
  readonly handle: SandboxProcessHandleV1;
  readonly unsubscribeData: () => void;
  readonly unsubscribeExit: () => void;
}

interface ManagedProcess {
  readonly id: string;
  readonly workspaceId: string;
  readonly command: string;
  readonly label: string;
  readonly network: boolean;
  readonly startedAt: string;
  readonly output: BoundedTextBuffer;
  status: BackgroundProcessStatusV1;
  endedAt?: string;
  exitCode?: number;
  handle?: SandboxProcessHandleV1;
  lifetimeTimer?: ReturnType<typeof setTimeout>;
  unsubscribeData?: () => void;
  unsubscribeExit?: () => void;
}

export class CodeTerminalManager {
  readonly #buffers = new Map<string, BoundedTextBuffer>();
  readonly #shells = new Map<string, ActiveShell>();
  readonly #startingShells = new Map<
    string,
    { promise: Promise<void>; cancelled: boolean }
  >();
  readonly #processes = new Map<string, ManagedProcess>();
  readonly #startingProcesses = new Map<
    string,
    { workspaceId: string; cancelled: boolean }
  >();
  readonly #subscribers = new Set<(event: TerminalEventV1) => void>();
  readonly #statusSubscribers = new Set<
    (event: TerminalStatusEventV1) => void
  >();
  readonly #maxBufferBytes: number;
  readonly #maxProcessOutputBytes: number;
  readonly #maxProcessesPerWorkspace: number;
  readonly #maxTotalProcesses: number;
  readonly #now: () => Date;
  #disposed = false;

  public constructor(
    private readonly sandbox: CodeSandboxV1,
    options: CodeTerminalManagerOptionsV1 = {},
  ) {
    this.#maxBufferBytes = Math.max(
      1_024,
      options.maxBufferBytes ?? DEFAULT_TERMINAL_BUFFER_BYTES,
    );
    this.#maxProcessOutputBytes = Math.max(
      1_024,
      options.maxProcessOutputBytes ?? DEFAULT_PROCESS_OUTPUT_BYTES,
    );
    this.#maxProcessesPerWorkspace = Math.max(
      1,
      options.maxProcessesPerWorkspace ?? MAX_PROCESSES_PER_WORKSPACE,
    );
    this.#maxTotalProcesses = Math.max(
      1,
      options.maxTotalProcesses ?? MAX_TOTAL_PROCESSES,
    );
    this.#now = options.now ?? (() => new Date());
  }

  /** Subscribes to live terminal output and lifecycle events across workspaces. */
  subscribe(listener: (event: TerminalEventV1) => void): () => void {
    this.#subscribers.add(listener);
    return () => {
      this.#subscribers.delete(listener);
    };
  }

  /** Subscribes specifically to shell and background-process exit/stop status events. */
  onStatus(listener: (event: TerminalStatusEventV1) => void): () => void {
    this.#statusSubscribers.add(listener);
    return () => {
      this.#statusSubscribers.delete(listener);
    };
  }

  /** Streams command output (e.g. from code.run / code.test) into the terminal pane. */
  recordCommandOutput(
    workspaceId: string,
    label: string,
    chunk: string,
    stream: TerminalStreamV1 = "stdout",
  ): void {
    const id = assertWorkspaceId(workspaceId);
    if (!chunk) return;
    this.#appendAndEmit({
      at: this.#now().toISOString(),
      chunk,
      ...(label ? { label: label.slice(0, 120) } : {}),
      source: "command",
      stream,
      workspaceId: id,
    });
  }

  /** Starts a persistent interactive Linux PTY shell inside the workspace (reuses if alive). */
  async startShell(workspaceId: string): Promise<{
    readonly workspaceId: string;
    readonly running: boolean;
    readonly reused: boolean;
  }> {
    const id = assertWorkspaceId(workspaceId);
    this.#assertNotDisposed();
    if (this.#shells.has(id)) {
      return { reused: true, running: true, workspaceId: id };
    }
    const existingStart = this.#startingShells.get(id);
    if (existingStart) {
      await existingStart.promise;
      return {
        reused: true,
        running: this.#shells.has(id),
        workspaceId: id,
      };
    }

    const state = { cancelled: false, promise: Promise.resolve() };
    const startPromise = (async () => {
      const handle = await this.#spawnPtyShell(id);
      if (state.cancelled || this.#disposed) {
        handle.kill();
        return;
      }
      const unsubscribeData = handle.onData((chunk, stream) => {
        this.#appendAndEmit({
          at: this.#now().toISOString(),
          chunk,
          source: "shell",
          stream,
          workspaceId: id,
        });
      });
      const unsubscribeExit = handle.onExit((code) => {
        const active = this.#shells.get(id);
        if (active?.handle === handle) {
          active.unsubscribeData();
          active.unsubscribeExit();
          this.#shells.delete(id);
          this.#emitStatus({
            at: this.#now().toISOString(),
            ...(code !== null ? { exitCode: code } : {}),
            kind: "shell_exited",
            workspaceId: id,
          });
        }
      });
      this.#shells.set(id, { handle, unsubscribeData, unsubscribeExit });
    })();
    state.promise = startPromise;
    this.#startingShells.set(id, state);
    try {
      await startPromise;
    } finally {
      if (this.#startingShells.get(id) === state) {
        this.#startingShells.delete(id);
      }
    }
    return { reused: false, running: this.#shells.has(id), workspaceId: id };
  }

  /** Writes user input to the workspace's running persistent shell (capped at 16 KB). */
  writeShell(workspaceId: string, data: string): void {
    const id = assertWorkspaceId(workspaceId);
    if (typeof data !== "string")
      throw new CodeTerminalError("Shell input must be a string.");
    if (Buffer.byteLength(data, "utf8") > MAX_SHELL_WRITE_BYTES) {
      throw new CodeTerminalError(
        `Shell input is capped at ${MAX_SHELL_WRITE_BYTES} bytes per write.`,
      );
    }
    const active = this.#shells.get(id);
    if (!active) {
      throw new CodeTerminalError(
        `No shell is running for workspace ${id}. Start one first.`,
      );
    }
    active.handle.write(data);
  }

  /** Stops the persistent shell for a workspace if one is running. */
  stopShell(workspaceId: string): boolean {
    const id = assertWorkspaceId(workspaceId);
    const starting = this.#startingShells.get(id);
    if (starting) {
      starting.cancelled = true;
    }
    const active = this.#shells.get(id);
    if (!active) return false;
    this.#shells.delete(id);
    active.unsubscribeData();
    active.unsubscribeExit();
    active.handle.kill();
    this.#emitStatus({
      at: this.#now().toISOString(),
      kind: "shell_exited",
      workspaceId: id,
    });
    return true;
  }

  isShellRunning(workspaceId: string): boolean {
    return this.#shells.has(assertWorkspaceId(workspaceId));
  }

  getBuffer(workspaceId: string): string {
    return this.#buffers.get(assertWorkspaceId(workspaceId))?.text() ?? "";
  }

  clearBuffer(workspaceId: string): void {
    this.#buffers.get(assertWorkspaceId(workspaceId))?.clear();
  }

  /** Starts a managed background process (dev server, watcher) inside the workspace. */
  async startProcess(
    workspaceId: string,
    command: string,
    options: {
      readonly network?: boolean;
      readonly label?: string;
      /**
       * Starts the process somewhere other than the sandbox: used for a folder
       * the owner switched to "Run on this computer", after approval.
       */
      readonly spawn?: () => Promise<SandboxProcessHandleV1>;
      /** Output already printed, for a command that moved to the background. */
      readonly initialOutput?: string;
      /** Stops the process after this long, for work that should finish. */
      readonly maxLifetimeMs?: number;
    } = {},
  ): Promise<BackgroundProcessInfoV1> {
    const wsId = assertWorkspaceId(workspaceId);
    this.#assertNotDisposed();
    if (
      typeof command !== "string" ||
      !command.trim() ||
      command.length > MAX_COMMAND_CHARS ||
      command.includes("\0")
    ) {
      throw new CodeTerminalError(
        `The command needs 1 to ${MAX_COMMAND_CHARS} characters and no NUL bytes.`,
      );
    }

    const { totalRunning, workspaceRunning } = this.#countActiveProcesses(wsId);
    if (workspaceRunning >= this.#maxProcessesPerWorkspace) {
      throw new CodeTerminalError(
        `At most ${this.#maxProcessesPerWorkspace} background processes can run at once in a workspace. Stop one first.`,
      );
    }
    if (totalRunning >= this.#maxTotalProcesses) {
      throw new CodeTerminalError(
        `At most ${this.#maxTotalProcesses} background processes can run at once across all workspaces. Stop one first.`,
      );
    }

    const procId = `proc_${randomBytes(4).toString("hex")}`;
    const network = options.network === true;
    const label = (
      options.label?.trim() || command.trim().split("\n")[0]!
    ).slice(0, 120);
    const pending = { cancelled: false, workspaceId: wsId };
    this.#startingProcesses.set(procId, pending);

    let handle: SandboxProcessHandleV1;
    try {
      handle = options.spawn
        ? await options.spawn()
        : await this.#spawnProcess(wsId, `${command}\n`, network);
    } finally {
      this.#startingProcesses.delete(procId);
    }

    if (pending.cancelled || this.#disposed) {
      handle.kill();
      throw new CodeTerminalError(
        "The background process was stopped before it finished starting.",
      );
    }

    const entry: ManagedProcess = {
      command,
      handle,
      id: procId,
      label,
      network,
      output: new BoundedTextBuffer(this.#maxProcessOutputBytes),
      startedAt: this.#now().toISOString(),
      status: "running",
      workspaceId: wsId,
    };
    if (options.initialOutput) entry.output.append(options.initialOutput);
    if (options.maxLifetimeMs !== undefined) {
      entry.lifetimeTimer = setTimeout(() => {
        if (entry.status !== "running") return;
        entry.output.append(
          "\n[Stopped: it was still running after its background time limit.]\n",
        );
        this.stopProcess(entry.id);
      }, options.maxLifetimeMs);
      entry.lifetimeTimer.unref?.();
    }

    entry.unsubscribeData = handle.onData((chunk, stream) => {
      entry.output.append(chunk);
      this.#appendAndEmit({
        at: this.#now().toISOString(),
        chunk,
        label: entry.label,
        processId: entry.id,
        source: "process",
        stream,
        workspaceId: wsId,
      });
    });

    entry.unsubscribeExit = handle.onExit((code) => {
      clearTimeout(entry.lifetimeTimer);
      const wasRunning = entry.status === "running";
      if (wasRunning) {
        entry.status = "exited";
        entry.endedAt = this.#now().toISOString();
      } else if (!entry.endedAt) {
        entry.endedAt = this.#now().toISOString();
      }
      if (code !== null) {
        entry.exitCode = code;
      } else if (entry.exitCode === undefined && entry.status === "exited") {
        entry.exitCode = 1;
      }
      entry.unsubscribeData?.();
      entry.unsubscribeExit?.();
      entry.handle = undefined;
      if (wasRunning) {
        this.#emitStatus({
          at: entry.endedAt ?? this.#now().toISOString(),
          ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
          kind: "process_exited",
          label: entry.label,
          processId: entry.id,
          status: entry.status,
          workspaceId: wsId,
        });
      }
    });

    this.#processes.set(procId, entry);
    this.#pruneFinishedProcesses();
    return snapshotProcess(entry);
  }

  listProcesses(workspaceId?: string): readonly BackgroundProcessInfoV1[] {
    const filter =
      workspaceId !== undefined ? assertWorkspaceId(workspaceId) : undefined;
    const result: BackgroundProcessInfoV1[] = [];
    for (const entry of this.#processes.values()) {
      if (!filter || entry.workspaceId === filter) {
        result.push(snapshotProcess(entry));
      }
    }
    return result;
  }

  getProcess(processId: string): BackgroundProcessInfoV1 | undefined {
    const entry = this.#processes.get(processId);
    return entry ? snapshotProcess(entry) : undefined;
  }

  /** Resolves when the process ends, the wait is over, or the wait is stopped. */
  async waitForProcess(
    processId: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<BackgroundProcessInfoV1 | undefined> {
    if (this.#processes.get(processId)?.status === "running") {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          unsubscribe();
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        const unsubscribe = this.onStatus((event) => {
          if (event.kind === "process_exited" && event.processId === processId)
            done();
        });
        if (signal?.aborted) done();
        else signal?.addEventListener("abort", done, { once: true });
      });
    }
    return this.getProcess(processId);
  }

  readProcessOutput(processId: string, tailChars?: number): string {
    const entry = this.#processes.get(processId);
    if (!entry) {
      throw new CodeTerminalError(
        `There is no background process ${processId}.`,
      );
    }
    const text = entry.output.text();
    if (tailChars === undefined) return text;
    const limit = Math.max(
      0,
      Math.min(this.#maxProcessOutputBytes, Math.trunc(tailChars)),
    );
    return limit === 0 ? "" : text.slice(-limit);
  }

  stopProcess(processId: string): BackgroundProcessInfoV1 {
    const entry = this.#processes.get(processId);
    if (!entry) {
      throw new CodeTerminalError(
        `There is no background process ${processId}.`,
      );
    }
    if (entry.status === "running") {
      clearTimeout(entry.lifetimeTimer);
      entry.status = "stopped";
      entry.endedAt = this.#now().toISOString();
      const handle = entry.handle;
      entry.unsubscribeData?.();
      entry.unsubscribeExit?.();
      entry.handle = undefined;
      handle?.kill();
      this.#emitStatus({
        at: entry.endedAt,
        kind: "process_exited",
        label: entry.label,
        processId: entry.id,
        status: entry.status,
        workspaceId: entry.workspaceId,
      });
    }
    return snapshotProcess(entry);
  }

  /** Stops the shell and all running background processes for one workspace. */
  stopWorkspace(workspaceId: string): void {
    const wsId = assertWorkspaceId(workspaceId);
    this.stopShell(wsId);
    for (const pending of this.#startingProcesses.values()) {
      if (pending.workspaceId === wsId) pending.cancelled = true;
    }
    for (const entry of this.#processes.values()) {
      if (entry.workspaceId === wsId && entry.status === "running") {
        this.stopProcess(entry.id);
      }
    }
  }

  /** Cleanly kills every shell and background process across all workspaces (for app quit). */
  disposeAll(): void {
    this.#disposed = true;
    for (const starting of this.#startingShells.values()) {
      starting.cancelled = true;
    }
    for (const wsId of [...this.#shells.keys()]) {
      this.stopShell(wsId);
    }
    for (const pending of this.#startingProcesses.values()) {
      pending.cancelled = true;
    }
    for (const entry of this.#processes.values()) {
      if (entry.status === "running") {
        this.stopProcess(entry.id);
      }
    }
  }

  #assertNotDisposed(): void {
    if (this.#disposed) {
      throw new CodeTerminalError("The terminal manager has been disposed.");
    }
  }

  #countActiveProcesses(workspaceId: string): {
    totalRunning: number;
    workspaceRunning: number;
  } {
    let totalRunning = 0;
    let workspaceRunning = 0;
    for (const entry of this.#processes.values()) {
      if (entry.status === "running") {
        totalRunning += 1;
        if (entry.workspaceId === workspaceId) workspaceRunning += 1;
      }
    }
    for (const pending of this.#startingProcesses.values()) {
      if (!pending.cancelled) {
        totalRunning += 1;
        if (pending.workspaceId === workspaceId) workspaceRunning += 1;
      }
    }
    return { totalRunning, workspaceRunning };
  }

  #pruneFinishedProcesses(): void {
    if (this.#processes.size <= MAX_HISTORY_PROCESSES) return;
    for (const [id, entry] of this.#processes) {
      if (this.#processes.size <= MAX_HISTORY_PROCESSES) break;
      if (entry.status !== "running") {
        this.#processes.delete(id);
      }
    }
  }

  async #spawnPtyShell(workspaceId: string): Promise<SandboxProcessHandleV1> {
    if (this.sandbox.spawnShell) {
      return this.sandbox.spawnShell(workspaceId);
    }
    if (this.sandbox.spawnCommand) {
      return this.sandbox.spawnCommand(workspaceId, PTY_SHELL_SCRIPT, {
        network: false,
        pty: true,
      });
    }
    throw new CodeTerminalError(
      "This code sandbox does not support interactive shells.",
    );
  }

  async #spawnProcess(
    workspaceId: string,
    script: string,
    network: boolean,
  ): Promise<SandboxProcessHandleV1> {
    if (this.sandbox.spawnCommand) {
      return this.sandbox.spawnCommand(workspaceId, script, { network });
    }
    throw new CodeTerminalError(
      "This code sandbox does not support background processes.",
    );
  }

  #appendAndEmit(event: TerminalEventV1): void {
    let buffer = this.#buffers.get(event.workspaceId);
    if (!buffer) {
      buffer = new BoundedTextBuffer(this.#maxBufferBytes);
      this.#buffers.set(event.workspaceId, buffer);
    }
    buffer.append(event.chunk);
    for (const subscriber of this.#subscribers) {
      try {
        subscriber(event);
      } catch {
        // Never allow a subscriber exception to disrupt terminal streaming.
      }
    }
  }

  #emitStatus(statusEvent: TerminalStatusEventV1): void {
    const terminalEvent: TerminalEventV1 = {
      at: statusEvent.at,
      chunk: "",
      ...(statusEvent.exitCode !== undefined
        ? { exitCode: statusEvent.exitCode }
        : {}),
      kind: statusEvent.kind,
      ...(statusEvent.label ? { label: statusEvent.label } : {}),
      ...(statusEvent.processId ? { processId: statusEvent.processId } : {}),
      source: statusEvent.kind === "shell_exited" ? "shell" : "process",
      ...(statusEvent.status ? { status: statusEvent.status } : {}),
      stream: "stdout",
      workspaceId: statusEvent.workspaceId,
    };
    for (const subscriber of this.#subscribers) {
      try {
        subscriber(terminalEvent);
      } catch {
        // Never allow a subscriber exception to disrupt lifecycle events.
      }
    }
    for (const listener of this.#statusSubscribers) {
      try {
        listener(statusEvent);
      } catch {
        // Never allow a status subscriber exception to disrupt lifecycle events.
      }
    }
  }
}

function snapshotProcess(entry: ManagedProcess): BackgroundProcessInfoV1 {
  return {
    command: entry.command,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
    ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
    id: entry.id,
    label: entry.label,
    network: entry.network,
    startedAt: entry.startedAt,
    status: entry.status,
    workspaceId: entry.workspaceId,
  };
}
