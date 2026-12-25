# Several agents, one task

A conversation can hand parts of its work to other agents, from any provider, and put the results together.

![A conversation that split its work between Codex and Grok, then had Codex and Claude review it](shot:orchestration+phone-orchestration)

## Ask for it

Say so in your own words, and mention a model with `@` to choose who does what:

> Build search for the docs. Have Codex write the index and Grok the page, then get Claude to review both.

The agent you are talking to stays in charge. It writes the briefs, starts the workers, reads what comes back, and answers you.

## What a worker is

Each worker is a full agent with a conversation of its own. In a git repository it works on its own worktree, so workers do not touch each other's files or yours. In a plain folder, each has a separate folder for its output.

The whole run folds into one row in the conversation. Open the row to see the workers, and click one to read what it did or to answer it.

## Review by another model

A second model often sees what the first missed. Ask for a review by a different agent at the end, or use *Review changes* in the Changes panel at any time: it starts a reviewer that reads your uncommitted changes and edits nothing.

## Limits

*Settings › Collaboration* has the limits: how many workers run at once (4 to begin with) and how deep they may delegate in turn (2). Worktrees that workers leave behind are cleaned up for you.

Every worker uses its own provider's plan or key, so a wide run spends faster. [Usage and limits](usage.md) shows where you stand.
