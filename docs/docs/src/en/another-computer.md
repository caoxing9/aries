# Another computer

The computer with the sign-in, or the power, is often not the one in front of you. Pair the two and use one from the other.

![Choosing whose agent a new conversation gets: this computer's, or the Studio Mac's](shot:borrow)

## Two ways

| | Borrow Claude | Remote control |
|---|---|---|
| Good for | A computer where Claude is not signed in, or not installed | Work that lives on the other computer |
| Claude Code runs | On the other computer, with its sign-in and usage | On the other computer, as do its other agents |
| Files and commands | **Here**, in the folder you choose | There |
| Conversations | Here, in this computer's project | There, listed beside this one's in the sidebar |

They need not be on the same network. On the same one they connect directly, and from elsewhere peer to peer or through the relay, end-to-end encrypted. Aries has to be open on both.

## Borrow Claude

1. In the menu at the top of the sidebar, choose *Add host… › Borrow Claude*, then pick a computer nearby.
2. For a computer that is elsewhere, paste its link. You get it on that computer, from *Settings › Connections › Pair a device › Only Claude on this Mac*.
3. Start a new conversation in a project here. Under the box, choose whose agent it gets.

The agent works only through this computer's Aries. It reads, edits and runs commands in that folder, and sees none of the other computer's files, projects or conversations. What it reads is sent to the other computer, which passes it on to Claude.

Commands run in a sandbox kept to the folder. You are asked before one uses the network, your git sign-in, or a file such as `.env`.

> [!WARNING]
> A computer you pair from this dialog is trusted fully: a new conversation with its agent starts in Bypass, where commands run outside the sandbox, as you, and nothing is asked. In any other mode you are asked each time. For a computer that is not yours, turn this off in *Settings › Connections*.

To take a folder back, press *Stop access* in *Settings › Connections*.

Borrowing works between Macs and with Claude Code only for now. It takes pictures, but no other attachments.

## Remote control

1. On the other computer, open *Settings › Connections › Pair a device*.
2. On this one, choose *Add host… › Remote control* and pick it from the list, or paste its link.

Its projects and conversations are then listed in your sidebar beside your own. A conversation you start there runs there, with that computer's agents, files and tools.
