import assert from "node:assert/strict";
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
