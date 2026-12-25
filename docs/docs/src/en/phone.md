# Your phone

The phone app shows the conversations on your Mac and lets you do the same things: start work, answer questions, approve commands and read diffs.

![The conversations of a paired Mac](shot:phone-palette)
![A conversation](shot:phone-conversation)
![A diff](shot:phone-review)

## Pair it

1. On the Mac, open *Settings › Connections › Pair a device*. It shows a QR code.
2. In the phone app, scan it.

On the same Wi-Fi you can skip the code. The app lists the Macs nearby: tap yours, check that both screens show the same number, and approve on the Mac.

On Android, scan with the phone's camera app, or paste the pairing link.

![Add host lists the computers found on the same network](shot:nearby+phone-nearby)

> [!NOTE]
> The Mac has to be awake with Aries open. *Prevent sleep*, in Settings, keeps it awake while agents run.

## How it connects

The phone takes the first way that works:

- **On the same network**, directly to the Mac.
- **From anywhere else**, peer to peer, with nothing to set up. When the two cannot reach each other directly, their encrypted traffic goes through a relay.
- **Through your own relay**, if you run one. Enter the address of your `aries-relay` in *Settings › Connections* before you pair, so that the pairing link includes it.

All of it is end-to-end encrypted between the phone and the Mac. A relay passes on data it cannot read.

## What is on it

- **Chats** lists the conversations of every computer you paired. The button at the top right shows one computer alone.
- **Approvals and questions** appear in the conversation, and as notifications.
- **Changes** has the diffs, and pull requests with their checks.
- **Dictation**: speak a message, and the Mac turns it into text. See [Dictation](dictation.md).
- **Files** downloaded from a project go to the Aries folder in the Files app.

## Lock Screen and Home Screen

On iPhone, a Live Activity shows what your agents are doing on the Lock Screen and in the Dynamic Island. Widgets show what is left of your plans and how many tokens you used.

## Remove a phone

*Settings › Connections* on the Mac lists the paired devices. Remove one and it can no longer connect. You can also unpair all of them at once.
