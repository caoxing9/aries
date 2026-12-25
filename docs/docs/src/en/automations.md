# Automations

Have a conversation start, or a command run, at a set time or when something happens.

## Make one

Open *Automations* in the sidebar. Start from a template or from nothing, and choose:

1. **When it runs**: every day or week, every so often, or when an integration reports something, such as a new pull request.
2. **What it does**: start a conversation with a prompt, or run a command.
3. **Where**: in the project's folder, or on a new worktree each time.
4. **With what**: the agent, the model and the permission mode.

Nobody may be there to answer when it runs, so choose a permission mode that lets it finish, and put it on a worktree if it changes files.

You can run one now, pause it, and read the record of its past runs. *At most* limits how often it runs in a day.

> [!NOTE]
> Automations run on your Mac, so it has to be on and awake.

## Commands

A command runs with `sh` for up to 10 minutes, and the end of its output is kept in the record. Use one for things that need no agent, like a nightly backup.

## Start one from a script

From a terminal in Aries:

```sh
aries trigger "Triage new issues" --id 4312 --var url=https://github.com/acme/app/issues/4312
```

`--var` fills a value in the prompt, and `--id` names the event, so the same one is not handled twice.

## Integrations and plugins

Integrations connect Aries to another service and bring triggers. GitHub and Feishu come with Aries. A plugin packs triggers, templates and skills for others to install.

```sh
aries plugin add https://github.com/acme/aries-plugin
aries plugin list
aries plugin update <id>
aries plugin remove <id>
```

To hand your own setup to someone, choose *Save as a file to share* on its card, or with `aries plugin pack <id>`. Leave your keys out with `--no-secrets`.

> [!WARNING]
> A plugin runs scripts on your Mac as you. Install only what you trust.
