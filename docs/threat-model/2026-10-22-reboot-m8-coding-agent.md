# Reboot M8: coding agent

## What changed

- The chat loop has coding tools: `code.workspaces`, `code.clone`,
  `code.read`, `code.search`, `code.edit`, `code.run`, `code.test`,
  `git.status`, `git.diff`, `git.commit`, and, with GitHub connected,
  `git.push` and `github.create_pull_request`.
- Work happens in workspaces inside the Teyrin WSL distro (Ubuntu-24.04), as
  the unprivileged user `teyrin-code`, one directory per workspace. A folder
  the owner picks in a main-owned dialog is copied in; a repository is
  fetched by main as a bare clone and checked out inside the sandbox.
- Every edit, command and commit takes a checkpoint (a commit on
  `refs/teyrin/checkpoint`, built with its own index). The Code screen shows
  the whole change as a live diff and can undo any step.

## Threats and controls

| Threat                                                                                    | Control                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A model-written command reads or changes the owner's files                                | Commands run only in the WSL distro, which has drive mounts and Windows interop off, as `teyrin-code` in a 0700 workspace root. There is no host shell tool. A granted folder is copied in (`tar`), never mounted.                                                                                                                                                                                              |
| A command sends the code somewhere (rule 3, "leaves the machine")                         | Every sandbox command runs in its own network namespace (`unshare --net`) with no network. `code.run` with `network: true` asks the owner first, showing the exact command, and is recorded in the action ledger (`code.network_run`).                                                                                                                                                                          |
| A command leaves a process behind (for example to watch a later approved network command) | Each command runs in its own PID namespace (`unshare --pid --fork --kill-child`); when it ends, everything it started is killed. Commands have a time limit (at most 15 minutes) and capped output.                                                                                                                                                                                                             |
| The GitHub token reaches the model, the sandbox or a log (rule 1)                         | Clone and push run in main (`host-git.ts`), not the sandbox. The sandbox hands over git objects only: a bare clone going in and a bundle of the new commits coming out. The token reaches git through one process's environment and a credential helper scoped to `https://github.com`; git output is scrubbed of it. Tool results and approvals never contain it (tested).                                     |
| A repository's config or hooks run code in main during clone or push                      | Main uses a fresh bare repository with no user or system config (`GIT_CONFIG_NOSYSTEM`, an empty global config), hooks pointed at an empty folder, `protocol.allow=never` with only https allowed, no redirects, and `fetch.fsckObjects`. A bare clone has no checkout, so no files are written from the repository; checkout happens in the sandbox. Nothing from the sandbox's `.git/config` is read by main. |
| A push or pull request happens without the owner knowing                                  | `git.push` and `github.create_pull_request` go through the approval gate with the exact repository, branch, commits, title and description, and are recorded in the action ledger (`github.push`, `github.pull_request.create`). Pushes never use force and are refused for non-GitHub remotes.                                                                                                                 |
| A clone fetches something the owner did not ask for                                       | `code.clone` needs approval. The Code screen's clone is the owner's own action. Only https URLs without credentials (or GitHub ssh remotes, rewritten to https) are accepted.                                                                                                                                                                                                                                   |
| Repository text steers the model (rule 2)                                                 | Workspace content is returned as confidential, untrusted tool results. It cannot change approvals, tools or permissions; every network step is still gated.                                                                                                                                                                                                                                                     |
| Paths, branch names or text break out of a script                                         | Paths must be relative with no `..`; branch names are checked; every value goes into scripts as a single-quoted shell word, and file contents and patches go on stdin, never into the script.                                                                                                                                                                                                                   |
| Undo or remove loses work                                                                 | Undo restores a recorded checkpoint and keeps the commits on the checkpoint ref until the workspace is removed. Removing a workspace deletes only the sandbox copy, after a main-owned confirmation; the owner's folder or repository is untouched.                                                                                                                                                             |

## Not covered

- A real push to GitHub and a real pull request were not run (they need the
  owner's account); the push path is tested up to the bundle, with a local
  remote standing in for GitHub.
- The sandbox has git, python3 and coreutils. Node, pip, make and compilers
  are not installed; installing them is the owner's choice (an approved
  networked `code.run` can do it inside the sandbox).
