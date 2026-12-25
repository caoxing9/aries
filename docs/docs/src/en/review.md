# Review

Read what an agent changed, send it back with comments, and take it all the way to a merged pull request.

![All of a project's changes side by side](shot:review+phone-review)

## Read the changes

`⇧⌘D` opens *Changes* beside the conversation: every changed file, updated as the agent works. Open it in a tab for more room, and switch between one column and side by side. `⌘P` finds a changed file by name.

## Comment

Click a line, or select several, and write a comment. Comments collect until you send them, so the agent gets them together as one review and can answer them in one go.

## Commit and push

The same panel has git's everyday commands: commit, push, pull, stash and switch branch. They are in `⌘K` as well. Leave the commit message empty and Aries writes one.

## Pull requests

Create a pull request from the panel, watch its checks and merge it when they pass. Aries uses GitHub's `gh` command on your Mac for this, so install it and run `gh auth login` once.

A conversation on a worktree can be archived by itself once its branch is merged. The setting is *Archive after merge*, under *Settings › Worktrees*.

## On the phone

The phone shows the same diffs, and pull requests with their checks and comments. These go through your Mac's `gh`, so there is nothing to sign in to on the phone.
