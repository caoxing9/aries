# Permissions

The permission mode says what an agent may do without asking you. Each conversation has its own, under the message box, and you can change it at any time.

## Modes

| Mode | What happens |
|---|---|
| Always Ask | You are asked before edits and commands |
| Accept File Edits | Edits go through, other actions still ask |
| Plan Mode | The agent reads and plans, and changes nothing until you approve the plan |
| Auto | A reviewer built into the agent decides, by how risky the action is |
| Bypass, or Full Access | Nothing is asked |

Which of them you see depends on the agent, because each has its own set:

- **Codex** has *Read Only*, *Default Permissions* (what your `~/.codex/config.toml` says), *Auto* and *Full Access*.
- **DeepSeek Harness** works in a file sandbox: *Workspace* writes inside the project, *Read Only* changes nothing, *Full Access* has no sandbox.

> [!WARNING]
> In Bypass and Full Access an agent can run any command as you, including ones that delete files. Keep them for work you could throw away, such as a worktree.

## Answer a request

A card shows the command or the edit, with three answers:

- **Allow** lets this one through.
- **Always allow** lets it and others like it through from now on.
- **Deny** refuses it. The agent carries on and looks for another way.

You can answer in the conversation, at the Mac's notch, or on your phone. `⌘I` lists everything waiting for you, in every conversation.

## Plans and questions

In Plan Mode the agent's plan comes as a card. Approve it to start the work, or write what should change. A question from the agent offers its options, and you can always type an answer of your own.
