# Sophon desktop (Electron)

The Electron client that is to replace the NSH app on the desktop. It talks to
the same `sophon-service` over the same WebSocket protocol; the service is
unchanged.

```
sophon-service (Rust)        ← unchanged
      ▲ WebSocket on 127.0.0.1, hello with the local credential
      │
desktop/
  src/main/        finds and starts the service (`daemon start`), reads its
                   address and token, opens folders and links
  src/preload/     `window.sophon`: what the renderer may ask of the main process
  src/renderer/    React 19 + Tailwind 4: the whole UI, connected to the
                   service directly
```

## Develop

```sh
cargo build -p sophon-service        # from the repository root, once
cd desktop
npm install
npm run dev                          # Electron with hot reload
```

`npm run typecheck`, `npm test` (Vitest) and `npm run build` are what CI runs.

The app starts the service on `~/.sophon/service`, the one the installed
Sophon uses. **Use a throwaway home while developing**: the service adopts
`~/.paseo` on its first start and stops the Paseo daemons it finds.

```sh
SOPHON_SERVICE_HOME=~/.sophon-dev/service npm run dev
```

| Variable | What it does |
|---|---|
| `SOPHON_SERVICE_HOME` | The service's home (default `~/.sophon/service`) |
| `SOPHON_SERVICE_BIN` | The `sophon-service` program to run |
| `SOPHON_SERVICE_DIR` | A folder holding `sophon-service` |

Without these, the program is the one a packaged app carries, else
`../target/debug/sophon-service`, else `../target/release/…`, else the first on
`PATH`.

## What is here

- Connection: start the service, hello with the local credential, reconnect
  with backoff, a banner while disconnected
- Sidebar: pinned workspaces, projects and their workspaces with status dots
  and diff stats; pin, rename, archive; add a project folder
- New workspace: project, local or worktree, agent, model, thinking and mode,
  first message, in one request
- Workspace: one tab per conversation, a new conversation tab (⌘T), rename and
  archive
- Conversation: live streaming (text deltas, tool calls replaced by id, task
  list, compaction and retries), history paging upwards, Markdown with Shiki
  highlighting, tool rows that open to their detail, the context meter
- Permission cards: tool (the service's actions: Allow, Always allow, Deny),
  plan, and questions with options and a free answer
- Composer: Enter sends, Shift+Enter breaks the line (input methods are left
  alone), Esc or the button stops, Tab takes the suggested next message; while
  the agent works a message joins the turn
- Live model, thinking and mode pickers

Not yet, against [the client checklist](../docs/parity.md): diff review and
Explorer, terminals, files and the editor, git and pull requests, image
attachments, slash commands and `@` mentions, sub-agents and background work,
rewind and fork, history and import, schedules and plugins, settings, usage,
the command palette, notifications, pairing a phone, and packaging.
