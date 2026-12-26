import assert from "node:assert/strict";
import test from "node:test";

import { storeReleaseCheck } from "../src/main/app-release-channel.js";
import { parseReplyReport, sendReplyReport } from "../src/main/reply-report.js";
import { resolveLoginItemSettings } from "../src/main/tray-lifecycle.js";
import {
  applyStoreFolders,
  isStoreCopy,
  parseStorePackage,
} from "../src/main/windows-store.js";

const FAMILY = "FieldRadar.Teyrin_8wekyb3d8bbwe";
const MARKER = JSON.stringify({ familyName: FAMILY, schemaVersion: 1 });

test("only Windows says whether this is a Store copy", () => {
  assert.equal(isStoreCopy({ windowsStore: true }), true);
  assert.equal(isStoreCopy({}), false);
  assert.equal(isStoreCopy(), false);
});

test("a Store copy keeps its files where other programs can find them", () => {
  const env: NodeJS.ProcessEnv = {
    LOCALAPPDATA: "C:\\Users\\Sam\\AppData\\Local",
    TEMP: "C:\\Users\\Sam\\AppData\\Local\\Temp",
  };
  const made: string[] = [];
  const paths: Record<string, string> = {};
  applyStoreFolders({
    appPath: "app",
    env,
    makeFolder: (path) => made.push(path),
    read: () => MARKER,
    setPath: (name, path) => (paths[name] = path),
  });
  const own = `C:\\Users\\Sam\\AppData\\Local\\Packages\\${FAMILY}\\LocalCache`;
  assert.deepEqual(paths, {
    temp: `${own}\\Temp`,
    userData: `${own}\\Teyrin`,
  });
  assert.deepEqual(made, [`${own}\\Teyrin`, `${own}\\Temp`]);
  // Commands and WSL are given the same temporary folder.
  assert.equal(env["TEMP"], `${own}\\Temp`);
  assert.equal(env["TMP"], `${own}\\Temp`);
});

test("a Store copy that can't tell where its files go doesn't guess", () => {
  for (const [marker, localAppData] of [
    ["{}", "C:\\Users\\Sam\\AppData\\Local"],
    [MARKER, undefined],
    [MARKER, "AppData"],
  ] as const) {
    assert.throws(() =>
      applyStoreFolders({
        appPath: "app",
        env: localAppData ? { LOCALAPPDATA: localAppData } : {},
        makeFolder: () => assert.fail("nothing should be made"),
        read: () => marker,
        setPath: () => assert.fail("nothing should be moved"),
      }),
    );
  }
  assert.equal(
    parseStorePackage(
      JSON.stringify({ familyName: "..\\x_8wekyb3d8bbwe", schemaVersion: 1 }),
    ),
    undefined,
  );
});

test("the Store, not Teyrin, updates and starts a Store copy", () => {
  const { offer, status } = storeReleaseCheck("0.10.7", {
    builtAt: "2026-12-25T13:32:09.487Z",
    commit: "0bb11de1a973",
    dirty: false,
    schemaVersion: 1,
  });
  assert.equal(offer, undefined);
  assert.equal(status.state, "up_to_date");
  assert.equal(status.source, "store");
  assert.equal(status.current?.version, "0.10.7");
  assert.equal(
    resolveLoginItemSettings({
      execPath: "Teyrin.exe",
      isPackaged: true,
      isStoreCopy: true,
      platform: "win32",
      startWithWindows: true,
    }),
    null,
  );
});

test("a report holds only what the person chose to send", async () => {
  const sent: { body?: unknown; url?: string } = {};
  const options = {
    appVersion: "0.10.7",
    fetcher: (async (url: string, init: RequestInit) => {
      sent.url = url;
      sent.body = JSON.parse(String(init.body));
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    platform: "win32" as const,
    serviceUrl: "https://link.example",
  };
  await sendReplyReport(
    parseReplyReport({ chatId: "c1", note: " Rude ", reason: "hateful" }),
    options,
  );
  assert.equal(sent.url, "https://link.example/v1/reports");
  assert.deepEqual(sent.body, {
    appVersion: "0.10.7",
    note: "Rude",
    platform: "windows",
    reason: "hateful",
  });
  const { reply } = parseReplyReport({
    note: "",
    reason: "wrong",
    reply: "a".repeat(9_000),
  });
  assert.equal(reply?.length, 6_000);
  for (const wrong of [
    null,
    { note: "", reason: "constructor" },
    { note: "a".repeat(1_001), reason: "other" },
    { note: "", reason: "other", reply: 5 },
  ]) {
    assert.throws(() => parseReplyReport(wrong));
  }
  for (const [status, message] of [
    [429, /Too many/u],
    [502, /Try again later/u],
  ] as const) {
    await assert.rejects(
      sendReplyReport(parseReplyReport({ note: "", reason: "other" }), {
        ...options,
        fetcher: (async () => new Response("{}", { status })) as typeof fetch,
      }),
      message,
    );
  }
});
