# Multi-project hub — draft

Status: proposal, not implemented.

## Goal

One hub process serves several projects. Each project keeps its own
`.agentmaestro/` directory as source of truth. A hub with exactly one project
behaves as it does today.

## Registry

`~/.agentmaestro/projects.json` (override: `AGENTMAESTRO_HOME`), written atomically with
the same lock technique as `counter.ts`, mode `0600`:

```json
{
  "version": 1,
  "default": "shop",
  "projects": [
    { "id": "shop", "root": "/path/to/shop", "name": "Shop", "enabled": true },
    { "id": "docs", "root": "/path/to/docs", "name": "Docs", "enabled": true }
  ]
}
```

- `id`: stable slug (`[a-z0-9-]{1,40}`), never reused for another root; the root
  is stored as a real path. A missing root shows as "unavailable", it does not
  stop the hub.
- Only a local CLI call or a loopback request may add or remove a project.
  Requests name an `id`, never a path.

## Selecting a project

| Surface | Form | Without a selection |
|---|---|---|
| HTTP | `/p/<id>/tasks`, `/p/<id>/events`, … | old paths serve the default project |
| UI | project menu in the header (the cell already exists), links under `/p/<id>/` | default project |
| CLI | `--project <id>` / `AGENTMAESTRO_PROJECT` / nearest `.agentmaestro` root | nearest root, as today |
| MCP | `--project` at `mcp install`; optional `project` tool argument later | root of the working directory |
| Discovery | hub announces its URL only; `GET /projects` lists ids and names | — |

A prefix is preferred to a header or cookie: it is bookmarkable, works for SSE,
and two tabs can show two projects. An unknown id is a 404, never a fallback to
the default.

## Isolation

- Introduce `ProjectContext { id, root, events, presence, watchdog, eventLog,
  dispose() }`. Services keep their `cwd` parameter; only process-wide state moves
  into the context.
- IDs (`TSK-0001`) stay unique per project. Everything crossing a project boundary
  (UI overview, logs) carries `project/TSK-0001`.
- SSE streams, replay cursors, presence, single-claim checks and check-ins are per
  project. An agent may be idle in one project and busy in another.
- One broken database or watcher marks that project unavailable; the hub and the
  other projects keep running. `/health` reports per project.
- Remote access: in a first version, one login sees all enabled projects.
  Per-project accounts are out of scope and must be documented as such.

## Settings page and modules

`/settings` (hub) and `/p/<id>/settings` (project). Writes require loopback
(`trustsLoopback`) plus a same-origin check; the remote listener is read-only at
first. Values are validated by the config schema; unknown keys are preserved.

```json
{ "modules": { "messages": true, "decisions": true, "budget": true,
               "team": true, "watchdog": true, "remoteAccess": false } }
```

A module is a descriptor: `id, title, nav?, registerRoutes?, registerCli?, start?,
configSchema?, defaultEnabled`. Tasks, handoffs and health are core and cannot be
switched off. Off means: no navigation entry, routes answer 404, no background
job, data untouched. Missing `modules` means today's behaviour. Modules are
compiled in; loading third-party code is not part of this proposal.

## Migration and compatibility

1. No registry: `server start` runs as today with the project found from the
   working directory (implicit id `default`).
2. `agentmaestro project add [path] [--id <id>]` registers a project; nothing is moved
   or rewritten. `project remove` only edits the registry.
3. `agentmaestro init` offers registration, it never does so silently.
4. Old clients keep using unprefixed paths and reach the default project. Risk:
   an old client in project B would write to the default project. New clients
   therefore send their project name and a mismatch is a 409. Old clients send
   none; once two projects are registered, unprefixed writes are rejected unless
   the hub setting `allowLegacyWrites` is on.
5. Going back: start the hub in single-project mode; project data is unchanged.

## Affected places

| Area | Today | Change | Days |
|---|---|---|---:|
| `core/paths.ts`, new `projectRegistry.ts` | root found by walking up from cwd | registry, validation, locking | 1 |
| `server/index.ts`, `cli/commands/server.ts` | `buildApp(cwd)`, `startServer(cwd)`; single instance per port | contexts, start/stop per project | 1.5 |
| `server/routes.ts` (51 routes), `boardNotes.ts` | closure over `cwd` | Fastify plugin per context, mounted at `/p/<id>` and `/` | 1.5 |
| `server/events.ts`, `eventLog.ts`, `fsWatch.ts` | global bus, dedup map without project key, one `durableEventCwd`, one cached DB handle, global error map | per context; otherwise equal ids in two projects suppress each other | 2 |
| `services/presenceService.ts`, `checkinService.ts`, `server/watchdog.ts`, `statusRefresh.ts` | process-wide maps and timers | per context | 1.5 |
| `server/board/*`, `team.ts`, `messages.ts`, `activity.ts`, `decisions.ts`, `archive.ts`, `agentHealth.ts`, `taskDetail.ts`, `askDetail.ts`, `ui-shared.ts` | absolute links, `fetch('/…')`, `EventSource('/events')`, global `localStorage` keys | base-path helper, project menu, scoped keys | 2.5 |
| `cli/index.ts` (`resolveContext`, about 40 call sites), `remoteClient.ts`, `watch.ts`, `work.ts`, `start.ts` | cwd or server URL | `--project`, prefix in the client | 1.5 |
| `mcp/server.ts`, `mcp/install.ts`, `pushChannel.ts`, `agentSetup.ts` | `AGENTMAESTRO_SERVER` plus cwd, hooks written per project | pass the project id through | 1 |
| `remoteAuth.ts`, `pwa.ts`, `mdns.ts`, `discovery.ts` | one start URL, one safe-next check | prefix handling | 0.5 |
| Settings page, module registry | — | new | 2.5 |
| Tests and docs | single project | isolation matrix, migration, old-client tests | 2.5 |

Total: 18 working days (estimated range 14–22). Suggested order, each step
shippable: (1) `ProjectContext` without behaviour change, 5 d; (2) registry and
prefixed routes, 4 d; (3) UI, CLI, MCP, 6 d; (4) settings and modules, 3 d.

## Acceptance checks

- Two projects both own `TSK-0001`; claim, SSE, replay, presence and watchdog never
  mix.
- A hub without registry passes the existing test suite unchanged.
- Deleting one project root while running leaves the other project usable.
- A path in a request can never select a project.

## Open questions

- Is one shared remote login enough, or are per-project accounts required?
- May one agent hold one claim per project, or one claim overall?
- Should the overview page aggregate reviews and questions over all projects?
