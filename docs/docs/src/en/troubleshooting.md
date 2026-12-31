# Troubleshooting

What to try when something does not work, and how to tell us about it.

## An agent is not found

Aries looks on your shell's `PATH`, in the usual install folders, and inside the Claude and Codex apps. If the command works in a terminal but Aries does not see it, restart Aries, then look at *Settings › Providers*. That page can also install the agent for you.

## An agent says it is not signed in

It uses the same sign-in as in the terminal. Run the agent once in a terminal (`⌘J`) and sign in there, or use the button in *Settings › Providers* where there is one.

## The phone cannot connect

1. Is the Mac awake, with Aries open?
2. On the same Wi-Fi, did you allow *Local Network* for Aries on the iPhone? It is in the iPhone's *Settings › Privacy & Security › Local Network*.
3. Some guest and office networks keep devices apart. Try mobile data: the phone then goes peer to peer.
4. If it still fails, remove the phone in *Settings › Connections* on the Mac and pair it again.

## My conversations are gone

The list belongs to the computer you are connected to. Check which one that is, in the menu at the top of the sidebar or at the top right of *Chats* on the phone. Archived conversations are in the history.

## Homebrew does not know `trust`

Run `brew update` and try again.

## macOS asks whether to open `claude`, `codex` or `antigravity`

macOS asks this the first time a command installed with Homebrew runs. Choose *Open*. Aries then marks later versions as approved, so an update does not bring the question back. It does so only for versions from the same developer that Apple has notarized. To be asked each time, turn off *Settings › Providers › Keep macOS's approval after an update*.

## Dictation or computer use does nothing

Both need permission from macOS. Look under *System Settings › Privacy & Security* for *Microphone*, *Accessibility* and *Screen Recording*, and restart Aries after a change.

## Tell us

*Help › Report an Issue…* sends a report without a GitHub account. *Help › Copy Diagnostics* copies the versions and the end of the log, with keys blanked, to paste into it. You can also open an [issue on GitHub](https://github.com/caoxing9/aries/issues).
