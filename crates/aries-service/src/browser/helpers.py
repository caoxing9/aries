"""Aries helpers for browser-use's browser_exec. Load them into the session once:

    exec(open('{{SCRIPTS}}/helpers.py').read())

They use browser-use's own helpers (use_my_chrome, cdp, js), so they only work inside browser_exec.
"""

import os
import socket
import time
from pathlib import Path

# Aries writes this file with the folder it is in.
_CURSOR_JS = Path('{{SCRIPTS}}/cursor.js').read_text()
_CURSOR_OFF_JS = (
    "(()=>{window.__ariesCursor=false;"
    "for(const e of document.querySelectorAll('#aries-cursor,.aries-ripple'))e.remove()})()"
)
_pointer = {'x': 700.0, 'y': 300.0}
_cursor_scripts = []  # identifiers of the cursor script, one per tab it was turned on in


def connect_my_chrome(port=9222):
    """Attach to the user's own Chrome (its tabs and logins), or say what the user has to do.

    browser-use finds that Chrome through DevToolsActivePort in Chrome's profile folder. macOS keeps
    an agent started by the Aries service from reading that folder, so browser-use believes remote
    debugging is off and stays on its own temp Chromium. Chrome's chrome://inspect switch serves the
    browser endpoint on its port whatever id the URL names, so point browser-use there directly.
    """
    try:
        return use_my_chrome()
    except RuntimeError as e:
        if 'not ready' not in str(e):
            raise
    probe = socket.socket()
    probe.settimeout(1)
    try:
        probe.connect(('127.0.0.1', port))
    except OSError:
        raise RuntimeError(
            "The user's Chrome is not open for agents. Ask them to open chrome://inspect/#remote-debugging "
            'in their own Chrome, tick "Allow remote debugging for this browser instance", and click Allow '
            'when Chrome asks. It lasts until Chrome quits.'
        ) from None
    finally:
        probe.close()
    os.environ['BU_CDP_WS'] = f'ws://127.0.0.1:{port}/devtools/browser/aries'
    from browser_use.browser import local

    local.live_debug_dirs = lambda: [Path.home() / 'Library/Application Support/Google/Chrome']
    try:
        return use_my_chrome()
    except Exception as e:
        raise RuntimeError(
            f'{e} -- if Chrome shows an "Allow remote debugging?" prompt, ask the user to click Allow, then call '
            'connect_my_chrome() again.'
        ) from None


def cursor_on():
    """Show the Aries cursor and click ripples in the current tab, now and after each navigation."""
    _cursor_scripts.append(cdp('Page.addScriptToEvaluateOnNewDocument', source=_CURSOR_JS).get('identifier'))
    cdp('Runtime.evaluate', expression=_CURSOR_JS)
    cdp('Input.dispatchMouseEvent', type='mouseMoved', x=_pointer['x'], y=_pointer['y'])


def cursor_off():
    """Take the cursor out of the current tab."""
    for ident in list(_cursor_scripts):
        try:  # an identifier of another tab is unknown here: that tab keeps its cursor
            cdp('Page.removeScriptToEvaluateOnNewDocument', identifier=ident)
            _cursor_scripts.remove(ident)
        except Exception:
            pass
    cdp('Runtime.evaluate', expression=_CURSOR_OFF_JS)


def move_to(x, y, ms=600):
    """Glide the pointer to (x, y) on an ease-in-out curve; the page sees real mouse moves (hover works)."""
    x0, y0 = _pointer['x'], _pointer['y']
    steps = max(10, round(ms / 16))
    for i in range(1, steps + 1):
        t = i / steps
        e = 2 * t * t if t < 0.5 else 1 - (-2 * t + 2) ** 2 / 2
        cdp('Input.dispatchMouseEvent', type='mouseMoved', x=x0 + (x - x0) * e, y=y0 + (y - y0) * e)
        time.sleep(0.016)
    _pointer.update(x=x, y=y)


def tap(x, y, ms=600):
    """Glide to (x, y), pause a beat, and click."""
    move_to(x, y, ms)
    time.sleep(0.12)
    for kind in ('mousePressed', 'mouseReleased'):
        cdp('Input.dispatchMouseEvent', type=kind, x=x, y=y, button='left', clickCount=1)
        time.sleep(0.05)


def find_text(text, index=0):
    """Viewport center [x, y] of the index-th visible leaf element whose text is exactly `text`, or None."""
    return js(
        "(()=>{const e=[...document.querySelectorAll('*')].filter(e=>e.childElementCount===0"
        f"&&e.textContent.trim()==={text!r}&&e.offsetParent)[{int(index)}];"
        "if(!e)return null;e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();"
        "return [r.x+r.width/2,r.y+r.height/2]})()"
    )


def tap_text(text, index=0, ms=600):
    """tap() on the element find_text() finds; raises when there is none."""
    point = find_text(text, index)
    if not point:
        raise LookupError(f'no visible element with text {text!r}')
    tap(*point, ms=ms)
    return point


def type_slowly(text, per_char=0.05):
    """Type into the focused element one character at a time, as a person would."""
    for ch in text:
        cdp('Input.insertText', text=ch)
        time.sleep(per_char)


print('aries-browser helpers: connect_my_chrome, cursor_on, cursor_off, move_to, tap, tap_text, find_text, type_slowly')
