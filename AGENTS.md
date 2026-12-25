# Working in this repository

## No comments

Code here carries no comments. Directories, file names, function names and types say what it is and why it is there.

- When something needs explaining, rename it, split it into a smaller function, or move it to a file or directory whose name says it.
- This holds for new code in every language. Older comments in Rust, Swift, Kotlin, CSS, shell and YAML have not been removed yet: do not add to them.
- In TypeScript and JavaScript, oxlint enforces it: `aries/no-comments` (`scripts/oxlint/no-comments.mjs`) fails `pnpm run lint` and CI.
- Only bare tool directives are allowed, with no prose after them: `oxlint-disable-next-line <rule>`, `eslint-disable-next-line <rule>`, `@ts-expect-error`, `oxfmt-ignore`, `prettier-ignore`, `/// <reference />` and shebangs.
- Do not disable the rule or add files to its ignore list to get past it. Generated files are the exception.
- Why a change was made goes in the commit message and the pull request.
