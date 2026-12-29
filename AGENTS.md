# Working in this repository

## No comments

Code here carries no comments. Directories, file names, function names and types say what it is and why it is there.

- When something needs explaining, rename it, split it into a smaller function, or move it to a file or directory whose name says it.
- This holds for new code in every language. Older comments in Rust, Swift, Kotlin, CSS, shell and YAML have not been removed yet: do not add to them.
- In TypeScript and JavaScript, oxlint enforces it: `aries/no-comments` (`scripts/oxlint/no-comments.mjs`) fails `pnpm run lint` and CI.
- Only bare tool directives are allowed, with no prose after them: `oxlint-disable-next-line <rule>`, `eslint-disable-next-line <rule>`, `@ts-expect-error`, `oxfmt-ignore`, `prettier-ignore`, `/// <reference />` and shebangs.
- Do not disable the rule or add files to its ignore list to get past it. Generated files are the exception.
- Why a change was made goes in the commit message and the pull request.

## Architecture boundaries

The repository has exactly two cores; everything else is a thin platform shell:

- **Single backend core (`crates/aries-service`)**: All backend business logic, persistent state, CLI discovery/updates, model catalogs, diffs, pictures, push records, usage scans, GitHub PRs, and sub-agent turn projections belong in Rust. Never add new backend business logic, disk state writes, or PATH scanning to `desktop/src/main` or `desktop/src/shared`.
- **Single frontend core (`packages/core` and `packages/bridge`)**: All shared client state machines, WS RPC session/feature stores, pure UI projections, and encrypted transport live in `packages/`. Never duplicate session or feature stores across `desktop/src/renderer` and `mobile/src`, and keep `packages/core` free of DOM, Node, React, Electron, and Expo imports.
- **No fallback layering**: Fix bugs at their single source of truth. Never add frontend or Electron fallback parsers/heuristics to mask missing or malformed backend data; remove legacy fallbacks as soon as Rust emits canonical fields.
- **Rust 2024 module discipline**: Use `foo.rs` + `foo/*.rs` (never `mod.rs`), keep root facades thin with private submodules, keep new files focused and bounded, and never hold a `RefMut<Host>` borrow across `.await`.
