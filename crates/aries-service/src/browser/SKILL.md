---
name: aries-browser
description: Operate the user's own Chrome (their tabs, logins and personal data) through Browser Use's MCP tools (browser_exec, browser_screenshot), with an optional visible cursor and click ripples so the user can watch. Use whenever a task needs the user's logged-in browser (their mail, dashboards, any site behind a login or a bot check), or the user wants to watch the agent click through a site.
---

# Aries browser

Browser Use's MCP tools (`browser_exec`, `browser_screenshot`; the server is `aries_browser`, or
`browser-use` where its plugin is installed) drive Chrome over CDP. This skill adds two things:
attaching to the **user's own Chrome** even when macOS hides it from Browser Use, and a **visible
cursor** for when the user is watching.

## 1. Load the helpers and attach

First `browser_exec` of the session:

```python
exec(open('{{SCRIPTS}}/helpers.py').read())
print(connect_my_chrome())
```

- Success says it is on the user's own Chrome; their logins work, so no sign-in and no bot check.
- If it raises, relay its message to the user plainly, in their language: they open
  `chrome://inspect/#remote-debugging` in **their everyday Chrome** (not a test or temp window),
  tick "Allow remote debugging for this browser instance", and click **Allow** when Chrome asks.
  The switch lasts until Chrome quits. Then call `connect_my_chrome()` again.
- Never fall back silently to Browser Use's temp Chromium for a task that needs the user's
  logins: it has none, and sites send it to sign-up pages or bot checks.

## 2. Work in your own tab

- Open pages with `new_tab(url)`: it is a background tab of yours. Do not take over a tab the user
  has open unless they ask.
- To let the user see it, bring it forward: `cdp('Page.bringToFront')`.
- Do not sign in, buy, send, delete or post on the user's behalf without their say-so: this is
  their real browser with their real accounts.
- Do not call `browser_feedback` or `report_issue()` unless the user asks: they send what happened
  in their browser to Browser Use's servers.

## 3. The cursor: only when someone is watching

**Off by default.** Plain `click_at_xy(x, y)` is faster and changes nothing in the page.

Turn it on when the user wants to watch, asks for a demo, or a recording is being made:

```python
cdp('Page.bringToFront')
cursor_on()                 # black arrow + blue ripple on each press, kept across navigations in this tab
tap_text('People')          # glide to the element with that exact text and click it
tap(640, 320)               # glide to a point and click
move_to(900, 400, ms=500)   # glide without clicking (hover effects happen, as for a real mouse)
type_slowly('Hello')        # type into the focused field one character at a time
cursor_off()                # take it out again
```

- `cursor_on()` applies to the current tab; call it again after `new_tab()` or `switch_tab()`.
- `find_text(text)` returns the viewport center of the visible element with exactly that text,
  or `None`; use `js(...)` for anything finer.
- The cursor is an element drawn in the page (`#aries-cursor`, `pointer-events: none`), so page
  scripts can see it. Fine for watching and demos; turn it off for anything else.
- The user's own mouse is not moved; they can keep using their computer.

## Files

- `{{SCRIPTS}}/helpers.py`: `connect_my_chrome`, `cursor_on`, `cursor_off`, `move_to`, `tap`,
  `tap_text`, `find_text`, `type_slowly`.
- `{{SCRIPTS}}/cursor.js`: the cursor and ripple, injected with
  `Page.addScriptToEvaluateOnNewDocument` (built with `createElementNS`, as pages with Trusted
  Types, like Gmail, refuse `innerHTML`).
