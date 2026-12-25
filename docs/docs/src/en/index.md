# Introduction

Aries is a free, open source app for running coding agents on your own computer and commanding them from your Mac, iPhone and Android.

![A finished turn in Aries: the plan, the edits and the test run in the conversation, the diff in the Changes panel](shot:conversation+phone-conversation)

You already have the agents: Claude Code, Codex, Gemini CLI, Antigravity, Grok Build, DeepSeek Harness. Aries runs them through a small service on your Mac and gives you one place to start them, follow their work, answer their questions and review what they changed. Your phone talks to the same service, so a conversation started at the desk goes on in your pocket.

## What you can do with it

- **Run any agent in one window.** Each conversation has its own agent, model, thinking effort and permissions, in a folder or on a git worktree of its own. See [Conversations](conversations.md).
- **Split a task between agents.** One conversation hands parts of its work to agents of other providers, then has others review it. See [Several agents, one task](several-agents.md).
- **Review before it lands.** Read the diffs, comment on a line, send the comments back, commit, and merge the pull request. See [Review](review.md).
- **Leave the desk.** Approve, answer and start work from your phone. See [Your phone](phone.md).
- **Use another computer.** Borrow its Claude for a folder here, or work on its projects from here. See [Another computer](another-computer.md).
- **Set things up once.** Memory, skills, MCP servers and keys are shared by every agent. See [Shared memory](memory.md).

## How it fits together

| Part | What it does |
|---|---|
| The service | Runs on your Mac, starts the agents and keeps the conversations. It comes with the app. |
| The Mac app | The window: conversations, changes, terminals, files, settings. |
| The phone app | The same conversations on iPhone, iPad and Android, connected to your Mac. |

An agent in Aries is the same command-line program you would run in a terminal, with its own sign-in and its own settings. Aries has no account to create and adds no model of its own: what you use counts towards the plan or the API key you already have.

## Words used here

- **Project**: a folder on your computer, usually a git repository.
- **Conversation**: one agent at work in a project. It keeps its history, and you can go on with it at any time.
- **Worktree**: a second checkout of the same repository on its own branch, so that two agents do not edit the same files.
- **Provider**: where an agent comes from, such as Claude Code or Codex, or an account or API endpoint you added.
- **Host**: a computer running Aries. Your phone, or another Mac, can connect to several.

## Next

[Install Aries](install.md), then follow the [quick start](quick-start.md).
