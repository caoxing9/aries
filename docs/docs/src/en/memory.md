# Shared memory

One memory for every agent: how you like things done, and what each project needs. Tell Claude once, and Codex knows it too.

![Settings, Memory: what agents remember about you and about each project](shot:memory)

## Save something

Say it in any conversation:

> Remember that we use pnpm here, never npm.

Agents also save the preferences and corrections you give along the way, and look the memory up when they start a task.

## Two kinds

- **About you** goes with you into every project, such as "keep replies short".
- **About a project** is used only there, such as "deploys go through the staging branch".

## You stay in control

*Settings › Memory* lists everything that is remembered. You can edit, pin or delete any of it.

- What you wrote or pinned yourself is never changed by an agent.
- What a worker suggests waits under *To review* until you accept it.
- Passwords and keys are not kept. Use [Secrets](secrets.md) for those.

Each memory is a plain file on your Mac.

## Claude Code's own memory

Claude Code keeps notes of its own per project. Turn on *Share Claude Code's own memory* to let the other agents read them.
