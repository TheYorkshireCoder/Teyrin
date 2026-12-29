import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { shellCommandDeletes } from "../src/main/shell-delete-check.js";

const DELETES = [
  "rm notes.txt",
  "/bin/rm -rf build",
  '"rm" x',
  "pnpm build && rm -rf /tmp/x",
  "for f in *; do rm $f; done",
  "if true; then rm x; fi",
  "{ rm x; }",
  "(cd docs && rm x)",
  "FOO=1 rm x",
  "sudo -u bob rm x",
  "timeout 5 nohup rm x &",
  'bash -c "cd docs; rm -rf x"',
  "sh -c 'sh -c \"rm x\"'",
  'echo "$(rm x)"',
  "bash <<E\nrm x\nE",
  "ls | xargs -I{} /bin/rm {}",
  "find . -name '*.log' -delete",
  "find . -name a -exec rm {} +",
  "find . -exec sh -c 'rm \"$1\"' _ {} \\;",
  "npx --yes rimraf dist",
  "pnpm exec rimraf dist",
  "npx prisma migrate reset --force",
  "npx -y prisma migrate reset --force",
  "npx wrangler d1 delete db",
  "npx --yes vercel rm site --yes",
  "npx vercel rm site --yes",
  "pnpm dlx prisma migrate reset --force",
  "pnpm exec wrangler d1 delete db",
  "yarn dlx vercel rm site --yes",
  "bunx prisma migrate reset --force",
  "npm exec --yes -- prisma migrate reset --force",
  "git tag -d v1.0.0",
  "git tag --delete release-1",
  "perl -e 'unlink \"notes.txt\"'",
  "perl -e 'unlink @ARGV' notes.txt",
  "perl -ne 'unlink'",
  "cp /dev/null notes.txt",
  "cp -f /dev/null important.log",
  "> notes.md",
  ": > notes.md",
  "tee notes.md < /dev/null",
  "printf '' | tee notes.md",
  "< /dev/null tee notes.md",
  "tee -i notes.md",
  "docker compose down",
  "docker compose -f compose.prod.yml down",
  "docker compose rm -f",
  "docker-compose down",
  "docker-compose -f docker-compose.yml down",
  "podman compose down",
  "podman-compose down",
  "docker system prune -af",
  "git clean -xdf",
  "git -C repo reset --hard HEAD~1",
  "git checkout -- .",
  "git restore .",
  "git stash drop",
  "git branch -D work",
  "rsync -a --delete a/ b/",
  "mv report.docx /dev/null",
  "docker volume rm data",
  "docker exec db psql -c 'DROP TABLE users'",
  "psql <<E\nDELETE FROM users;\nE",
  "node -e \"require('fs').rmSync('x')\"",
  "node -e \"require('child_process').execSync('rm -rf x')\"",
  "python3 - <<'E'\nimport os\nos.remove('x')\nE",
  "python -c \"import subprocess; subprocess.run(['rm','x'])\"",
  "del /f /s file.docx",
  'cmd.exe /c "del x"',
  "rd /s /q C:\\Docs",
  "Get-ChildItem | % { Remove-Item $_ }",
  'powershell -NoProfile -Command "Remove-Item x"',
  "[System.IO.File]::Delete('x')",
  'echo "unclosed & rm x',
  "$(which rm) x",
  "if exist x del x",
  'forfiles /c "cmd /c del @file"',
  "mise exec -- rm x",
  "pnpm exec rm x",
  "uv run python -c \"import os; os.remove('x')\"",
];

const LEAVES_ALONE = [
  "pnpm test",
  "npm rm lodash",
  "docker run --rm image",
  "docker compose up",
  "docker compose ps",
  "docker compose logs -f",
  "docker-compose ps",
  "tee -a notes.md",
  "tee --append notes.md",
  "printf 'more\\n' | tee -ia notes.md",
  "tee /dev/null",
  "node scripts/remove.js",
  "python -m pytest -k unlink",
  "make clean",
  "cat rm.txt",
  "find . -name rm",
  "ls | grep rm",
  'grep -rn "rm -rf" src/',
  "grep -rn 'delete from' src",
  "rg -n 'os.remove(' --type py python/",
  "echo 'rm x'",
  'git commit -m "a; rm b"',
  'git commit -m "x (rm old)"',
  "git log --grep='drop table'",
  "git status",
  "git clean -nd",
  "git rm --cached x",
  "git restore --staged .",
  "git checkout main",
  "git branch -d merged",
  "ls # rm x",
  "echo ${rm}",
  "sudo grep rm x",
  "npx vitest run rm",
  "node -e \"console.log('rm')\"",
  "find . -name '*.ts' -exec grep -l rm {} +",
  "npm test > out.log 2>&1",
  "pnpm build > build.log",
  "node gen.js > src/generated.ts",
  "cat > src/new.ts",
  "echo done >> notes.md",
  "git tag -a v1.0.0 -m 'release'",
  "cp src/a.ts src/b.ts",
];

for (const command of DELETES) {
  test(`asks before: ${JSON.stringify(command)}`, () => {
    assert.equal(shellCommandDeletes(command), true);
  });
}
for (const command of LEAVES_ALONE) {
  test(`does not stop: ${JSON.stringify(command)}`, () => {
    assert.equal(shellCommandDeletes(command), false);
  });
}

test("a command built to be slow is answered quickly", () => {
  const started = performance.now();
  for (const command of [
    'sudo "$(a" '.repeat(2_000),
    `sudo ${"nice ".repeat(4_000)}ls`,
    `bash -c ${"bash -c x ".repeat(2_000)}`,
    `sudo ${"bash sudo ".repeat(2_000)}ls`,
    '"$('.repeat(8_000),
    `node ${"node ; ".repeat(4_000)}`,
    `find ${"-exec sudo find ".repeat(2_000)}`,
  ]) {
    shellCommandDeletes(command);
  }
  assert.ok(performance.now() - started < 3_000);
});

test("a command too tangled to follow is asked about", () => {
  assert.equal(shellCommandDeletes(`${"eval ".repeat(12)}ls`), true);
});

test("a long ordinary script is read to the end", () => {
  const script = "echo building && pnpm test\n".repeat(800);
  assert.equal(shellCommandDeletes(script), false);
  assert.equal(shellCommandDeletes(`${script}rm x`), true);
});

test("stdout redirection checks file existence and Git cleanliness when workspace cwd is known", () => {
  const repoDir = mkdtempSync(join(tmpdir(), "teyrin-shell-redir-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "generated.ts"),
      "export const v = 1;\n",
    );
    execFileSync("git", ["add", "src/generated.ts"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    // Everyday coding redirects targeting new files or clean Git-tracked files pass:
    assert.equal(
      shellCommandDeletes("npm test > out.log 2>&1", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("pnpm build > build.log", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("node gen.js > src/generated.ts", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("cat > src/new.ts", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("cat > src/generated.ts", { cwd: repoDir }),
      false,
    );

    // Overwriting an existing untracked file MUST ask (including quoted/escaped filenames with spaces):
    writeFileSync(join(repoDir, "notes.md"), "unsaved private notes\n");
    writeFileSync(join(repoDir, "my notes.md"), "unsaved spaced notes\n");
    assert.equal(shellCommandDeletes("> notes.md", { cwd: repoDir }), true);
    assert.equal(
      shellCommandDeletes("echo overwrite > notes.md", { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes('echo overwrite > "my notes.md"', { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes("echo overwrite > 'my notes.md'", { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes("echo overwrite > my\\ notes.md", { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes('echo new > "brand new file.md"', { cwd: repoDir }),
      false,
    );
    // Appending (`>>`) to an existing untracked file does NOT discard data:
    assert.equal(
      shellCommandDeletes("echo more >> notes.md", { cwd: repoDir }),
      false,
    );

    // Overwriting an existing Git-tracked file with dirty/unsaved changes MUST ask:
    writeFileSync(
      join(repoDir, "src", "generated.ts"),
      "export const v = 2; // dirty\n",
    );
    assert.equal(
      shellCommandDeletes("node gen.js > src/generated.ts", { cwd: repoDir }),
      true,
    );

    // `tee` uses the same smart workspace file check as `>`:
    // Brand-new files and append mode pass; existing untracked and dirty Git files ask.
    assert.equal(
      shellCommandDeletes("printf '' | tee brand-new.md", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("tee -a notes.md < /dev/null", { cwd: repoDir }),
      false,
    );
    assert.equal(
      shellCommandDeletes("tee --append notes.md < /dev/null", {
        cwd: repoDir,
      }),
      false,
    );
    assert.equal(
      shellCommandDeletes("tee notes.md < /dev/null", { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes("printf '' | tee notes.md", { cwd: repoDir }),
      true,
    );
    assert.equal(
      shellCommandDeletes("printf '' | tee src/generated.ts", { cwd: repoDir }),
      true,
    );

    // Clean Git-tracked file overwritten by `tee` is reversible via Git -> allowed:
    execFileSync("git", ["checkout", "--", "src/generated.ts"], {
      cwd: repoDir,
    });
    assert.equal(
      shellCommandDeletes("printf '' | tee src/generated.ts", { cwd: repoDir }),
      false,
    );
  } finally {
    rmSync(repoDir, { force: true, recursive: true });
  }
});
