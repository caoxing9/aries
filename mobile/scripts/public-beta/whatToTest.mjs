const MAX_LENGTH = 4000

const TEXT = {
  zh: {
    changes: '这一版的更新：',
    noChanges: '这一版包含若干改进和修复。',
    focus:
      '请重点测试：与电脑配对、切换网络或从后台返回后的重连、通知和实时活动。\n遇到问题请截图，通过 TestFlight 发送反馈。',
  },
  en: {
    changes: 'New in this build:',
    noChanges: 'Improvements and fixes.',
    focus:
      'Please try: pairing with your computer, reconnecting after a network change or a return from the background, notifications and Live Activities.\nIf something goes wrong, take a screenshot and send it as feedback in TestFlight.',
  },
}

export function changesFromSubjects(subjects) {
  return subjects
    .map((subject) => subject.match(/^(?:feat|fix)(?:\([^)]*\))?!?:\s*(.+?)(?:\s*\(#\d+\))?$/)?.[1])
    .filter(Boolean)
}

export function whatToTest(locale, changes) {
  const text = locale.startsWith('zh') ? TEXT.zh : TEXT.en
  if (!changes.length) return `${text.noChanges}\n\n${text.focus}`
  let list = text.changes
  for (const change of changes) {
    const longer = `${list}\n· ${change}`
    if (longer.length + 2 + text.focus.length > MAX_LENGTH) break
    list = longer
  }
  return `${list}\n\n${text.focus}`
}
