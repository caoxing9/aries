# Your data

Where conversations are kept, who can reach them, and what leaves your computer.

## Where things are

Everything is on the Mac that runs the agents:

| What | Where |
|---|---|
| Projects, conversations, settings | `~/.aries/service/` |
| The app's log | `~/.aries/aries.log` |
| The agents' own sessions | Where each agent keeps them, such as `~/.claude` and `~/.codex` |
| Shared skills | `~/.agents/skills` |

Your phone shows what is on the Mac it is connected to. Connect to another Mac, and you see that one's conversations.

## What leaves your computer

- **To the model providers**: what an agent sends, exactly as it would from a terminal.
- **To your own devices**: conversations, end-to-end encrypted. A relay in between cannot read them.
- **To GitHub**: a check for a new version of Aries, and pull requests when you use them.
- **When you report an issue**: what you wrote and chose to attach.

Aries has no accounts and no analytics. The [privacy policy](https://caoxing9.github.io/aries/privacy.html) has the details.

## Who can connect

Only devices you paired. Each one has its own key, and *Settings › Connections* lists them all. Remove a device there and it is cut off at once.

A paired phone can do what you can do in Aries, which includes running commands through an agent. Pair only devices that are yours.

## Spaces

A space has its own projects, conversations and automations, for another person or another kind of work on the same Mac. Make one under *Settings › Connections* and share it by itself.

> [!NOTE]
> A space keeps things apart in Aries. It is not a wall between users: its agents can still open any folder on the Mac.

## Read the code

Aries is open source under the Apache License 2.0. The service, the apps and the relay are all [on GitHub](https://github.com/caoxing9/aries).
