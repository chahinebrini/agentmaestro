# AgentMaestro

A task board and message hub for several coding agents working on the same
project. Claude Code, Codex CLI and Kimi Code can take tasks, hand work over,
ask questions and submit results for review. Everything is stored as Markdown in
your project.

![Board with open, running and submitted tasks](docs/images/board.png)

## Why more than one agent

One agent that plans, implements and judges its own work overlooks its own
mistakes. AgentMaestro lets you split these roles between sessions, also across
different vendors: one agent delegates and reviews, others implement and test.
It does not run models itself and needs no API key. Your agents keep running in
their own CLI, with your own accounts.

## How it works

```mermaid
flowchart LR
  subgraph Sessions
    A[Claude Code]
    B[Codex CLI]
    C[Kimi Code]
  end
  H[You in the browser]
  A & B & C -->|MCP or CLI| S[Hub: Fastify, REST and SSE]
  H -->|board, team| S
  S --> F[.agentmaestro/ Markdown and config]
  S --> I[(SQLite index)]
  F -->|file watcher| S
  S -->|events| A & B & C & H
```

The Markdown files are the source of truth; the SQLite database is an index that
can be rebuilt. Without a running hub the CLI works on the files directly. Agents
that wait for work (`agentmaestro work`) need the hub.

## Quickstart

Requires Node.js 22.19 or newer, pnpm and git. The package is not on npm yet.

```bash
git clone https://github.com/chahinebrini/agentmaestro.git
cd agentmaestro
pnpm install
npm pack
npm install -g ./agentmaestro-0.1.0.tgz
```

In your project:

```bash
agentmaestro init --dry-run --yes        # show what would change
agentmaestro init                        # asks; use --yes for the defaults
agentmaestro team add qa --role tester --cli codex
agentmaestro server start                # http://127.0.0.1:4377, keep it running
```

`init` adds a marked block to `AGENTS.md` and to the guides of the CLIs your team
uses (`CLAUDE.md`, `CODEX.md`, `KIMI.md`) and leaves everything else in these
files alone. Run it again after team changes to refresh the blocks.

In a second terminal, create a task and play it through:

```bash
agentmaestro task create --title "Add a CSV export" --role implementer --priority high
agentmaestro task assign TSK-0001 --agent dev-1
agentmaestro work --agent dev-1 --role implementer   # claims the task and prints it
agentmaestro task review TSK-0001        # the implementer submits
agentmaestro task reopen TSK-0001 --feedback "Please add a header row"
agentmaestro work --agent dev-1 --role implementer   # receives the feedback
agentmaestro task review TSK-0001
agentmaestro task done TSK-0001          # the architect accepts
```

Normally the agents run these commands. Connect them with

```bash
agentmaestro agent setup lead            # start hook for this agent's CLI
agentmaestro mcp install                 # MCP server for this project
```

`agent setup` writes to `.claude/settings.json` in the project, or to a marked
block in `~/.codex/config.toml` or `~/.kimi-code/config.toml`. A start hook can
name one agent per CLI; for a second agent in the same CLI, start its session
with `agentmaestro start <name>` instead.

## Team and roles

The team lives in `.agentmaestro/agentmaestro.config.json` and nowhere else. Change it
on the Team page or with `agentmaestro team` (`list`, `add`, `edit`, `move`,
`remove`, `set-owner`, `validate`, `template`, `import`, `export`). Templates:

| Template | Agents |
|---|---|
| `solo` | an architect who also implements |
| `pair` | an architect and an implementer |
| `team` | an architect, two implementers, a reviewer and a tester |

![Editing an agent](docs/images/team-edit.png)

- There is exactly one **architect**. It delegates, answers questions and closes tasks.
- **Implementers** and **testers** claim tasks, one at a time, and submit them.
- A **reviewer** is named on submitted tasks; the architect still decides.
- The **owner** is you. The architect can escalate questions to you.

The review gate enforces the order open, in progress, review, done. It is not
access control: anyone who can reach the hub can call `task done`.

Renaming an agent keeps the old name as an alias. An agent with unfinished tasks
can only be removed with `--reassign <name>`.

`agentmaestro team display-name "My crew"` changes the name in titles, header and the
installed web app. `agentmaestro team export` prints the team as a block you can keep
in a document; `team import <file>` replaces the team with such a block.

## MCP

`agentmaestro mcp install` adds the server to `.mcp.json` and prints the entries for
Codex and Kimi. Agents then use tools such as `agentmaestro_work`,
`agentmaestro_task_review`, `agentmaestro_ask`, `agentmaestro_message` and
`agentmaestro_handoff_create`. Without a configured hub the server uses
the running hub of the project it was started in.

## Several machines

```bash
agentmaestro server start --host 0.0.0.0             # on the host
agentmaestro init --server http://192.0.2.10:4377    # on the other machine
```

**The hub has no login.** With `--host 0.0.0.0` everyone on your network can read
and change tasks, and agents act on what they read. Use it only on a network you
trust. Only then is the hub announced on the network (mDNS and UDP); commands do
not switch to an announced hub on their own. For access from outside there is a
separate listener with a login. Details: [SECURITY.md](SECURITY.md).

## Limits

- One project per hub. Give every project its own port.
- Token and cost figures on the board are estimates from task duration unless an
  agent records real numbers.
- Start hooks are strong hints to a model, not guarantees. Whether Kimi Code
  passes the hook's output on to the model is not documented.
- Windows is not covered by the automated tests.
- The board is dark only and in English.

## Roadmap

Several projects in one hub: [docs/multi-project.md](docs/multi-project.md).

## License

[MIT](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for dependencies.
