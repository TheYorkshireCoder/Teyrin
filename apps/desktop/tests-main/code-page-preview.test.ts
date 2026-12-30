import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CodePagePreview } from "../src/main/code-page-preview.js";

test("a made page is shown from its folder, and nothing else can be read", async () => {
  const base = await mkdtemp(join(tmpdir(), "teyrin-page-"));
  const folder = join(base, "site");
  await mkdir(join(folder, "css"), { recursive: true });
  await mkdir(join(folder, ".git"));
  await writeFile(join(folder, "index.html"), "<h1>To do</h1>");
  await writeFile(join(folder, "css", "a.css"), "h1{color:red}");
  await writeFile(join(folder, ".env"), "KEY=1");
  await writeFile(join(folder, ".git", "x.json"), "{}");
  await writeFile(join(folder, "server.py"), "secret = 1");
  await writeFile(join(base, "outside.json"), "{}");
  await symlink(join(base, "outside.json"), join(folder, "linked.json"));
  const preview = new CodePagePreview();
  try {
    const address = await preview.addressFor(folder, "index.html");
    const first = await fetch(address, { redirect: "manual" });
    assert.equal(first.status, 302);
    // The pass leaves the address straight away.
    assert.equal(first.headers.get("location"), "/index.html");
    const cookie = first.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly; SameSite=Strict/u);
    const { origin } = new URL(address);
    const get = (path: string, headers: Record<string, string> = {}) =>
      fetch(`${origin}${path}`, {
        headers: { cookie: cookie.split(";")[0]!, ...headers },
        redirect: "manual",
      });
    assert.equal(await (await get("/index.html")).text(), "<h1>To do</h1>");
    assert.equal(await (await get("/")).text(), "<h1>To do</h1>");
    assert.match(
      (await get("/css/a.css")).headers.get("content-type")!,
      /^text\/css/u,
    );
    for (const path of [
      "/.env",
      "/.git/x.json",
      "/server.py",
      "/linked.json",
      "/%2e%2e/outside.json",
      "/..%2foutside.json",
      "/missing.html",
    ]) {
      assert.equal((await get(path)).status, 404, path);
    }

    // Without the pass, from another site, or under another name: refused.
    assert.equal((await fetch(`${origin}/index.html`)).status, 403);
    assert.equal(
      (await fetch(`${origin}/index.html?teyrin-pass=wrong`)).status,
      403,
    );
    assert.equal(
      (await get("/index.html", { "sec-fetch-site": "cross-site" })).status,
      403,
    );
    const renamed = await new Promise<number | undefined>((done, fail) => {
      const { port } = new URL(origin);
      httpRequest(
        {
          headers: { cookie: cookie.split(";")[0]!, host: "evil.example" },
          host: "127.0.0.1",
          path: "/index.html",
          port,
        },
        (response) => {
          response.resume();
          done(response.statusCode);
        },
      )
        .on("error", fail)
        .end();
    });
    assert.equal(renamed, 403);

    for (const page of ["../outside.html", "server.py", "gone.html"]) {
      await assert.rejects(
        preview.addressFor(folder, page),
        /not in the folder/u,
      );
    }
  } finally {
    preview.close();
    await rm(base, { force: true, recursive: true });
  }
});
