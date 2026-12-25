# Conversations

A conversation is one agent at work in one project. You can run as many as you like at the same time.

## Start one

`⌘N` starts a new conversation in any project, and `⌘T` another in the project you are in. Choose where it works:

- **In the folder**: the agent edits the files you have open.
- **On a new worktree**: the agent gets its own checkout on a new branch. Use this to run several agents on one repository without them getting in each other's way.

## Write a message

| Key | What it does |
|---|---|
| `Return` | Sends |
| `⇧Return` | New line |
| `↑` | From the start of the box, brings back messages you sent before |
| `@` | Mentions a file, or another conversation |
| `/` | Commands and skills |

Aries can also suggest the next message, which `Tab` accepts. Turn it on under *Settings › Experimental features › Input Predictions*.

Pictures and files go in where you paste or drop them, so you can write "make this look like that" around them.

## While the agent works

You can keep writing. What happens to the message is up to you:

- **Queue**: it waits for the end of the turn. `⌃Return` sends the first one waiting now.
- **Steer**: the agent takes it into account in the turn it is on.
- **Interrupt**: the agent stops and starts on it.

*Settings › Chat* says which one `Return` does, and `⇧⌘Return` does the other. `Esc` stops the agent and holds the queue.

## Ask on the side

Type `/btw` and a question to open a side chat. It knows the conversation, changes no files, and leaves the main thread as it was.

## Go back

Point at one of your messages for its menu:

- **Rewind** returns to that point: the conversation, the files, or both. With Codex, the conversation only.
- **Fork** starts a new conversation from there and keeps this one.

## Read a long one

Runs of steps fold into a line such as "Ran 3 commands, edited 2 files". Open it for each step, or choose *Full* under *Tool calls* in Settings to see every step as it happens. `⌘F` finds text in the conversation.

`⌘`-click a row in the sidebar to open the conversation in its own window.

## Keep the sidebar tidy

- **Pin** what you are working on, and give conversations labels.
- **Mute** a conversation, and it stops telling you about finished turns. Questions, approvals and failures still come through.
- **Archive** it when it is done. It stays in the history, and sending a message brings it back.

Deleting a conversation for good removes it from Aries. The agent's own session file stays where the agent keeps it.

## With the terminal

The agents keep their sessions themselves, so you can go back and forth:

- Go on with a conversation in the terminal, and Aries reads the new messages when you return.
- *Import* brings Claude Code, Codex and Antigravity sessions from the terminal into Aries.
