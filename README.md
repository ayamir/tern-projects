<div align="center">

English | [简体中文](README.zh-CN.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-en-dark.svg">
  <img src="docs/assets/banner-en-light.svg" width="900" alt="TP · Tern Project, parallel orchestration for coding agents">
</picture>

![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20Antigravity-8250df?style=flat-square)
![Frontends](https://img.shields.io/badge/Frontends-Tern%20Dashboard%20%C2%B7%20CLI-0e7490?style=flat-square)
![Node](https://img.shields.io/badge/Node-%E2%89%A5%2024-1a7f37?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-0969da?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-59636e?style=flat-square)](LICENSE)

**Maximize concurrency, minimize attention tax.**

TP runs multiple coding agents side by side in one project. You talk to a coordinator, and it hands tasks to independent threads.<br>
Anything that needs your decision becomes a gate; everything else rolls up to a dashboard. It works for any software, research, or documentation project.

[Quick start](#quick-start-in-3-minutes) · [How it works](#how-it-works) · [Features](#features) · [Commands](#command-reference) · [Architecture (Chinese)](docs/v2-architecture.md)

</div>

## 60-second demo

https://github.com/user-attachments/assets/681314df-d191-4781-971f-0101e422fa82

<p align="center"><sub>Animated walkthrough of a fictional project, 1080p, no sound</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-overview-en-dark.png">
  <img src="docs/assets/board-overview-en-light.png" alt="Overview page of the Tern dashboard: two pending gate cards above a table of open threads, most recently updated first">
</picture>

<p align="center"><sub><b>Overview</b>: the gates waiting for you come first, then each thread's role, status, progress, and PR</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/board-tracks-en-dark.png">
  <img src="docs/assets/board-tracks-en-light.png" alt="Tracks page of the Tern dashboard: tracks that need you, in progress, shelved, and done, with a table of batches">
</picture>

<p align="center"><sub><b>Tracks</b>: how a larger effort is split into batches, how far it has got, and what it is waiting for<br>Both screenshots show a fictional project. Batch status labels are translated here; the app currently shows them in Chinese.</sub></p>

## How it works

```mermaid
flowchart TB
    You(["You"]) <-->|"chat"| Coordinator["Coordinator"]
    You <-->|"decide"| Gates{{"Gates"}}
    Coordinator -->|"asks for a decision"| Gates
    Coordinator -->|"dispatches"| Threads
    subgraph Threads["Parallel threads"]
        direction LR
        Worker["Worker"] ~~~ Reviewer["Reviewer"] ~~~ Researcher["Researcher"] ~~~ Triager["Triager"]
    end
    Dispatcher["Dispatcher"] -->|"proposes merges"| Gates
    Dispatcher -->|"reviews and rework"| Threads
    Threads -->|"reports and PRs"| Ticker["Ticker"]
    Ticker -->|"wakes"| Dispatcher
    Threads -.->|"progress"| Tracks[("Tracks")]
    Threads -.->|"facts"| Ledger[("Ledger")]
```

Gate states and decisions also feed the tracks and the ledger. When a review raises a disagreement about the spec, the dispatcher passes it to the coordinator.

| Role | Tab color | What it does | Default workspace |
| --- | --- | --- | --- |
| Coordinator `coordinator` | Red | Talks with you, breaks down work, dispatches it, and reports back | Project directory |
| Dispatcher `dispatcher` | Cyan | Handles notifications in the background, arranges reviews, and sends rework back | Project directory |
| Worker `worker` | Blue | Completes tasks and delivers a report and a PR | Its own worktree and branch by default when a repository is specified |
| Reviewer `reviewer` | Green | Reviews PRs independently | Its own empty directory |
| Researcher `researcher` | Purple | Research, design, and prototypes | Its own worktree and branch by default when a repository is specified |
| Triager `triager` | Yellow | Stays on call to investigate issues, quiet by default | Its own empty directory |

The dispatcher is optional. Without it, the ticker wakes the coordinator directly.

## Features

### Multiple models in parallel, chosen by quota

- When a repository is specified, workers and researchers use their own worktree and branch by default, so several tasks can move forward at once.
- Mix Claude Code, Codex, and Antigravity in one project. A profile sets the client, model, and reasoning effort.
- `tp quota --json` reads what is left on each subscription, and `tp profile choose` picks the candidate profile with more quota to spare.

### Spend attention only on decisions

- **Gates** turn dispatches, merges, and other trade-offs into cards that state the behavior change, architecture impact, and risks.
- **Tracks** follow work that takes several batches. Batch progress, reviews, gates, and merges are derived automatically, with nothing to update by hand.
- The dashboard's Tracks page puts whatever needs you first. Open the prototype or report from there, or jump to the thread.

### Tern dashboard and CLI

- The thread table sorts by most recent update. Click the Thread, Status, or Updated header to change the order.
- Role badges match the colors of the Tern tabs. Click a thread to jump to its session.
- You can do everything without Tern: chatting, dispatching, approving, and checking progress all have commands.
- Threads run independently of the interface, so closing a terminal or tab does not interrupt them.

### Quiet background scheduling

- The ticker follows reports and PRs, and wakes the dispatcher or coordinator when something new happens.
- The dispatcher arranges an independent review of each PR by a different model family. If the review fails and the problems are within the original task, it sends the same thread back to fix them.
- Idle threads get a grace period (45 seconds by default). A thread waiting on a background job declares it with `tp report --waiting`, so it is not reported as stalled.

### Lean context, continuous review

- `tp context --active` folds resolved threads into one line, so each refresh takes up less context.
- `ledger.jsonl` records dispatches, usage, rework, gate decisions, and resolved threads. The core only writes it and never analyzes it.
- Tag different strategies with `policy_id`, then compare merge rate, rework, tokens, and time with `scripts/ledger-summary.ts`.
- `routines/` runs prompts, or commands you have approved, on a schedule. Use it for regular retrospectives.

## Installation

You need [mise](https://mise.jdx.dev), Git, Perl, `gh`, and at least one coding agent client that is signed in. To follow GitHub PRs, sign in to `gh` as well.

The examples below use Codex by default. If you only use Claude, replace the last line with `tp doctor --profile claude`; if you only use Antigravity, replace it with `tp doctor --profile antigravity`.

```sh
git clone https://github.com/ayamir/tern-projects.git
cd tern-projects
mise install
mise exec -- npm ci
ln -s "$PWD/bin/tp" ~/.local/bin/tp
tp doctor
```

> [!WARNING]
> **TP is not a sandbox.** Agents run in each client's Auto Mode by default, with your file and network permissions. Separate worktrees keep threads out of each other's way, but do not stop an agent from accessing other files. Use TP only with repositories and machines you trust.

## Quick start in 3 minutes

**1. Create a project**

```sh
tp init demo-app --goal 'Ship 1.0' --repo ~/dev/demo-app
```

The project is created in `~/tp-projects/demo-app`. Change the data root with `--root` or `TP_ROOT`.

This command sets both the coordinator and new threads to use Codex by default. If you only use Claude, run the command below instead. If you only use Antigravity, also replace both occurrences of `claude` with `antigravity`:

```sh
tp init demo-app --goal 'Ship 1.0' --repo ~/dev/demo-app --coordinator-profile claude --thread-profile claude
```

Write rules for the agents in `INSTRUCTIONS.md`, such as how to verify work and what a release requires. Model profiles go in `~/tp-projects/config.json`; without one, each client uses its default model.

**2. Install the Tern dashboard** (skip this if you only use the CLI)

```sh
tp dashboard install demo-app --frontend tern
```

- **On your phone**: connect to the host and search for "TP Project Dashboard" in the command palette. When you open it from a worktree or your home directory, it picks the active project, then the project named at install time, then the only registered project.
- **In a project session**: when a Tern session running the dashboard window plugin enters a TP project, it adds a dashboard tab in the background without taking focus. A phone connected to the same host session can switch straight to it. If you close the tab, bring it back with "Open TP Dashboard in Current Session".
- **On the desktop**: the quick window is still available as "TP Project Dashboard (Quick Window)".

**3. Start the coordinator**

```sh
tp open demo-app
```

This also starts the ticker. The first time you use a data root, the default frontend is Tern if it is running, otherwise the CLI. In Tern, chat with the coordinator directly and open TP Project Dashboard from the command palette. From the CLI, send messages with a command:

```sh
tp coordinator prompt demo-app --text 'Find out why sign-in got slower and propose a fix.'
```

**4. Dispatch and approve**

New projects ask for your approval before dispatching work. When the coordinator raises a gate, click Approve on the dashboard, or handle it with commands:

```sh
tp gate list demo-app
tp gate resolve demo-app g-0001 --action approve
tp board demo-app
```

After resolving a gate from the command line, tell the coordinator to continue. To have reviews and rework flow automatically, start the dispatcher too: `tp dispatcher start demo-app`.

## Command reference

`<slug>` is the project name and `<id>` is a thread number such as `t-0001`. `tp help` lists every command and option.

**Check progress**

| To | Run |
| --- | --- |
| View the project board | `tp board <slug>` |
| Refresh context with resolved threads folded | `tp context <slug> --active` |
| View a thread and its report | `tp thread show <slug> <id>` |
| View conclusions and questions | `tp activity list <slug>` |

**Dispatch and follow up**

| To | Run |
| --- | --- |
| Dispatch a task | `tp thread start <slug> --title TITLE --repo PATH --task-file FILE` |
| Choose a role | Add `--role worker\|reviewer\|researcher\|triager` |
| Add a request | `tp thread prompt <slug> <id> --text TEXT` |
| Switch profile in a fresh session | `tp thread restart <slug> <id> --profile NAME --fresh` |
| Open a manual session | `tp chat <slug> --repo PATH` |
| Close a thread | `tp thread resolve <slug> <id>` |

**Decisions and tracks**

| To | Run |
| --- | --- |
| List pending gates | `tp gate list <slug>` |
| Approve, send back, or defer | `tp gate resolve <slug> <gate> --action approve\|reject\|defer` |
| Create a track | `tp track add <slug> --title TITLE --goal TEXT` |
| Add a batch and bind a thread | `tp track batch <slug> k-0001/A --title TITLE --thread <id>` |
| Shelve a track | `tp track shelve <slug> k-0001 --reason TEXT --revisit TEXT` |
| List tracks | `tp track list <slug> --all` |

**Quota and background work**

| To | Run |
| --- | --- |
| Check subscription quota | `tp quota --json` |
| Pick one of several profiles | `tp profile choose <slug> <name> <name>` |
| Manage the dispatcher | `tp dispatcher start\|status\|restart\|stop <slug>` |
| Manage the ticker | `tp ticker start\|status\|stop` |
| Declare that a thread is waiting on a background job | `tp report --thread <slug>/<id> --percent N --activity TEXT --waiting` |

**Maintenance and retrospectives**

| To | Run |
| --- | --- |
| Check configuration and documents | `tp doctor <slug>` |
| Preview what can be cleaned up | `tp gc <slug> --dry-run` |
| Tag the current strategy | `tp set <slug> policy_id baseline` |
| Summarize the ledger (run in this repository) | `node scripts/ledger-summary.ts <slug>` |
| List and approve routines | `tp routine list <slug>`, `tp routine approve <slug> <name>` |

<details>
<summary><b>Directory layout and data files</b></summary>

Project data:

```text
~/tp-projects/
├── config.json          # Model profiles and default frontend, shared by all projects
└── demo-app/
    ├── project.toml     # Project configuration
    ├── INSTRUCTIONS.md  # Rules for the agents
    ├── TASKS.md         # Task board
    ├── memory/          # Long-term facts and preferences
    ├── routines/        # Scheduled routines
    ├── threads/         # Thread records, briefs, reports, and evidence
    ├── activity/        # Conclusions, questions, and decisions
    ├── gates/           # Gates
    ├── tracks/          # Tracks
    ├── inbox/           # Events to process
    ├── uploads/         # Read-only material you provide
    ├── ledger.jsonl     # Ledger
    └── .state/          # Runtime state and temporary files
```

This repository:

```text
src/core/        Data and rules
src/runtime/     Agent processes, dispatcher, and ticker
src/frontends/   CLI and Tern adapters
src/cli/         The tp command
tern-plugin/     Tern dashboard plugin
prompts/         Prompts for the six roles
scripts/         Ledger summary and v1 migration
```

Settings and fields are described in the [architecture document (Chinese)](docs/v2-architecture.md#数据根与项目目录).

Commit the team's `project.toml` and add `/project.local.toml` to the project's `.gitignore`.
The optional local file overrides `frontend`, `worktree_root`, and individual keys in `[profiles]`, `[workflow]`, and `[notify]`.
Local `[[repos]]` entries replace the entire shared list. Use top-level `repos = []` to clear it.
`tp set <slug> branch_owner alice` creates or updates `project.local.toml` for `tp-alice-<project>-t-xxxx` branches.
Use `tp set <slug> branch_owner ""` for the usual branch prefix, even if the shared file specifies an owner.
Other `tp set` commands edit the file supplying the key or repo list. New keys and lists go in `project.toml`.

</details>

## Migrating from v1

This command copies an old project to the new data root and leaves the source directory unchanged. See the steps in the [architecture document (Chinese)](docs/v2-architecture.md#从-v1-迁移).

```sh
node scripts/migrate-v1.ts <old-root>/<slug>
```

## Development

```sh
npm run typecheck && npm test
npm run test:tern   # Requires a running Tern
```

[Architecture and configuration](docs/v2-architecture.md) · [Contributing conventions](AGENTS.md) · [Changelog](CHANGELOG.md) (all in Chinese) · [MIT License](LICENSE)
