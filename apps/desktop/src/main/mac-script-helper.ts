import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

/**
 * Keeps one macOS script process running for a computer-control session.
 *
 * Starting a fresh one for every click costs a noticeable fraction of a
 * second each time. This one takes scripts over its input, answers one line
 * each, and is killed outright on Stop, a timeout or the end of the session.
 * Only this process can write to it, and only Teyrin's own scripts are sent.
 */

const HELPER_SCRIPT = String.raw`
ObjC.import('Foundation');
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const known = {};
  let waiting = '';
  const reply = (value) => {
    output.writeData($(JSON.stringify(value) + '\n').dataUsingEncoding(4));
  };
  for (;;) {
    const data = input.availableData;
    if (data.length == 0) return;
    waiting += ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, 4));
    let end;
    while ((end = waiting.indexOf('\n')) >= 0) {
      const line = waiting.slice(0, end);
      waiting = waiting.slice(end + 1);
      const request = JSON.parse(line);
      try {
        if (request.source) known[request.key] = new Function(request.source + '\nreturn run;')();
        // Lets the system tell this process which app is in front now.
        $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.005));
        reply({ id: request.id, result: String(known[request.key](request.args)) });
      } catch (error) {
        reply({ id: request.id, error: String(error && error.message || error) });
      }
    }
  }
}`;

export interface MacScriptHelperV1 {
  dispose(): void;
  run(
    script: string,
    args: readonly string[],
    signal?: AbortSignal,
  ): Promise<string>;
}

interface Waiting {
  readonly reject: (error: Error) => void;
  readonly resolve: (result: string) => void;
}

export function createMacScriptHelper(
  options: {
    readonly start?: () => ChildProcessWithoutNullStreams;
    readonly timeoutMs?: number;
  } = {},
): MacScriptHelperV1 {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const start =
    options.start ??
    (() =>
      spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", HELPER_SCRIPT], {
        // Nothing from Teyrin's own surroundings, such as keys, goes with it.
        env: {
          HOME: process.env["HOME"] ?? "",
          LANG: process.env["LANG"] ?? "en_GB.UTF-8",
          PATH: "/usr/bin:/bin",
          TMPDIR: process.env["TMPDIR"] ?? "/tmp",
        },
        stdio: "pipe",
      }));
  let child: ChildProcessWithoutNullStreams | undefined;
  let nextId = 1;
  let sent = new Set<string>();
  let waiting = new Map<number, Waiting>();

  /** Ends the process at once; the next script starts a new one. */
  const end = (reason: string): void => {
    const [ended, stranded] = [child, waiting];
    child = undefined;
    sent = new Set();
    waiting = new Map();
    ended?.kill("SIGKILL");
    for (const call of stranded.values()) call.reject(new Error(reason));
  };

  const ensure = (): ChildProcessWithoutNullStreams => {
    if (child) return child;
    const started = start();
    child = started;
    const decoder = new StringDecoder("utf8");
    let partial = "";
    let complaints = "";
    started.stdout.on("data", (chunk: Buffer) => {
      partial += decoder.write(chunk);
      let at: number;
      while ((at = partial.indexOf("\n")) >= 0) {
        const line = partial.slice(0, at);
        partial = partial.slice(at + 1);
        if (!line) continue;
        let answer: {
          readonly error?: string;
          readonly id: number;
          readonly result?: string;
        };
        try {
          answer = JSON.parse(line) as typeof answer;
        } catch {
          continue;
        }
        const call = waiting.get(answer.id);
        waiting.delete(answer.id);
        if (answer.error !== undefined) call?.reject(new Error(answer.error));
        else call?.resolve(answer.result ?? "");
      }
    });
    started.stderr.on("data", (chunk: Buffer) => {
      complaints = `${complaints}${chunk.toString("utf8")}`.slice(-2_000);
    });
    const gone = () => {
      if (child === started) {
        end(complaints.trim() || "The computer control helper stopped.");
      }
    };
    started.on("error", gone);
    started.on("exit", gone);
    started.stdin.on("error", gone);
    return started;
  };

  return {
    dispose: () => end("Computer control session is closed."),
    run(script, args, signal) {
      if (signal?.aborted) {
        return Promise.reject(new Error("Computer control was stopped."));
      }
      const running = ensure();
      const id = nextId++;
      const key = createHash("sha256").update(script).digest("base64");
      const isNew = !sent.has(key);
      sent.add(key);
      return new Promise<string>((resolve, reject) => {
        const onAbort = () => end("Computer control was stopped.");
        const timer = setTimeout(
          () => end("The app took too long to answer."),
          timeoutMs,
        );
        const settle = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        waiting.set(id, {
          reject: (error) => {
            settle();
            reject(error);
          },
          resolve: (result) => {
            settle();
            resolve(result);
          },
        });
        signal?.addEventListener("abort", onAbort, { once: true });
        const line = JSON.stringify({
          args,
          id,
          key,
          ...(isNew ? { source: script } : {}),
        });
        // Plain ASCII, so a chunk boundary can never split a character.
        running.stdin.write(
          `${line.replace(/[\u007f-\uffff]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`,
        );
      });
    },
  };
}
