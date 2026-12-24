import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  lacksLinuxKeyring,
  linuxAutostartEntry,
  linuxPasswordStore,
  syncLinuxAutostart,
} from "../src/main/linux-desktop.js";

test("Linux needs a real keyring", () => {
  const check = (backend: string, encryptionAvailable: boolean) =>
    lacksLinuxKeyring({ backend, encryptionAvailable });
  assert.equal(check("gnome_libsecret", true), false);
  assert.equal(check("kwallet6", true), false);
  assert.equal(check("gnome_libsecret", false), true);
  assert.equal(check("basic_text", true), true);
});

test("desktops Chromium does not know still use the Secret Service", () => {
  assert.equal(linuxPasswordStore("sway"), "gnome-libsecret");
  assert.equal(linuxPasswordStore(undefined), "gnome-libsecret");
  assert.equal(linuxPasswordStore("KDE"), undefined);
});

test("the autostart entry quotes the path it runs", () => {
  assert.match(
    linuxAutostartEntry("/opt/Teyrin/teyrin"),
    /^Exec="\/opt\/Teyrin\/teyrin" --background$/mu,
  );
  assert.match(
    linuxAutostartEntry('/home/a b/50%/$x"y'),
    /^Exec="\/home\/a b\/50%%\/\\\\\$x\\\\"y" --background$/mu,
  );
  assert.throws(() => linuxAutostartEntry("/opt/a\nExec=evil"));
});

test("autostart is written when it is on and removed when it is off", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "teyrin-autostart-"));
  const file = join(configDir, "autostart", "com.teyrin.desktop.desktop");
  try {
    const input = { configDir, execPath: "/opt/Teyrin/teyrin" };
    await syncLinuxAutostart({ ...input, enabled: false });
    assert.equal(existsSync(file), false);
    await syncLinuxAutostart({ ...input, enabled: true });
    assert.match(readFileSync(file, "utf8"), /^\[Desktop Entry\]/u);
    await syncLinuxAutostart({ ...input, enabled: false });
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(configDir, { force: true, recursive: true });
  }
});
