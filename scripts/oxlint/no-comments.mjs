const TOOL_DIRECTIVES = [
  /^\s*(?:eslint|oxlint)-disable-next-line\s+(?!aries\/)[@a-z][\w@/-]*(?:\s*,\s*(?!aries\/)[@a-z][\w@/-]*)*\s*$/,
  /^\s*@ts-expect-error\s*$/,
  /^\s*(?:prettier|oxfmt)-ignore\s*$/,
  /^\/\s*<reference\s[^>]*\/>\s*$/,
]

const FILE_START = { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }

const silencesItself = (comment) => /^\s*(?:eslint|oxlint)-disable(?!-next-line)/.test(comment.value)

const isToolDirective = (comment) =>
  comment.type === 'Shebang' || TOOL_DIRECTIVES.some((directive) => directive.test(comment.value))

const noComments = {
  meta: {
    type: 'suggestion',
    docs: { description: 'Disallow comments: names, files and directories carry the meaning.' },
    messages: {
      comment:
        'No comments. Say it with a name, a smaller function, a file or a directory. Only bare tool directives are allowed.',
    },
  },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (isToolDirective(comment)) continue
          context.report({ loc: silencesItself(comment) ? FILE_START : comment.loc, messageId: 'comment' })
        }
      },
    }
  },
}

export default {
  meta: { name: 'aries' },
  rules: { 'no-comments': noComments },
}
