# Aries for iPhone and Android (Expo)

The phone app: an Expo (React Native) client of `aries-service`, reached
through the Mac app's LAN bridge, peer to peer, or the relay. It shares the Mac app's
logic through the pnpm workspace: `@aries/core` (the service's model, the
timeline and its folding, the sidebar's rules, the session, the strings)
and `@aries/bridge` (the encrypted channel, pairing links, reaching a
host).

## Develop

```sh
pnpm install                     # from the repository root
cd mobile
pnpm exec expo prebuild -p ios   # ios/ (not committed), from app.config.ts
cd ios && LANG=en_US.UTF-8 pod install && cd ..
pnpm exec expo run:ios           # or build with xcodebuild, then `pnpm exec expo start`
pnpm run typecheck
```

Peer to peer is `modules/aries-p2p`: `crates/aries-p2p` built in Rust as
the app is (`build-rust.sh`, from the pod's build phase and the module's
Gradle task), so a native build needs [Rust](https://rustup.rs); missing
targets are added with rustup, and Android builds with the NDK's clang.
Away from the LAN the app takes the relay first when the pairing has one,
and tries the computer peer to peer (up to 8 s) only when the relay did not
answer, or when there is no relay (and not again for 10 minutes after it
failed, until the network changes or the app comes back); the bridge tells a device how it
is reached peer to peer, kept with the host (`Host.p2p`).

Dictation is `modules/aries-mic` (the microphone as 16 kHz samples, as it
is recorded) and `src/features/chat/dictation.ts`: the samples go to the
computer (`speech/…`, `docs/native-service.md`), which writes what is said
with the model chosen in Settings or its cloud service, piece by piece as
one speaks. Nothing is recognized on the phone, and a composer has its
microphone only when the computer's Aries dictates (`Host.dictates`, asked
each time it is connected to).

Sounds (dictation beginning and ending, a message sent) are the Mac's notes
(`@aries/core/tunes`) made samples in `src/lib/sounds.ts` and played by
`modules/aries-sound` as system sounds: no files, and none while the phone
is silenced.

A computer to try it against, on a throwaway home: `node desktop/e2e/phone-host.mjs`
(after `pnpm run build` in `desktop/`) writes its pairing link to
`/tmp/aries-phone-host.link`; `xcrun simctl openurl booted "$(cat /tmp/aries-phone-host.link)"`
pairs the Simulator with it.

## How it is written

- **Routes** are files in `src/app/` (expo-router). A screen sets its own
  header with `<Stack.Screen options={{ title }} />`; sheets use
  `presentation: 'formSheet'`. The home screen's tabs are `src/app/(tabs)/`.
- **Features** live in `src/features/<area>/` (components and the requests
  they make), routes in `src/app/` stay thin.
- **Styling** is Tailwind classes (`className`, Uniwind) on React Native's
  components, in the theme's colours: `bg-background`, `bg-grouped` (a
  list's backdrop), `bg-card`, `bg-secondary`, `text-foreground`,
  `text-muted-foreground`, `text-faint`, `text-primary`, `border-border`,
  `bg-destructive`, `text-success`, `text-warning`. Lists are inset grouped
  cards (`mx-4 rounded-xl bg-card`, rows `px-4 py-3`, a hairline between
  rows), as iOS Settings draws them. A colour in code: `useCSSVariable('--color-primary')`.
- **Icons**: `<Icon sf="…" md="…" />` (`src/components/Icon.tsx`): an SF
  Symbol on iOS, a Material icon on Android.
- **Strings**: every one through `t('English')` / `tf('{} files', n)` from
  `@/lib/i18n`, the English being the key; Chinese in
  `packages/core/src/i18n/zh/*.json` (reuse an entry the Mac app has before
  adding one). Components call `useZh()` to re-render when the language
  changes.
- **The service**: `useApp(selector)` reads the session's state (projects,
  workspaces, agents, providers, timelines, conn); `session()` has its
  actions (`sendMessage`, `createAgent`, `pinAgent`…) and its `client`
  (`client.request(type, body)`) for anything else. The Mac app's
  renderer (`desktop/src/renderer/src`) makes the same requests: look
  there for a request's name and shape.
- **Notices**: `notify('Copied')` (`@/lib/notice`).
