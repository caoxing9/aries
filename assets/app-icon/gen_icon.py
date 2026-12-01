"""Sophon's icon: a magic circle of stars, drawn in warm neon on near-black.

Two rings, between them a ring of runes that are code (`</> { } λ ⌘ 0 1`),
inside them an eight-pointed star of one stroke ({8/3}: every third point,
eight times), an octagon and a small ring at its heart, the centre left
empty (the pole star's place, which the rings turn round).

    gen_icon.py macos   out.svg   the macOS icon: the squircle, its shadow
    gen_icon.py ios     out.svg   iOS / Expo: full bleed (the system masks it)
    gen_icon.py tinted  out.svg   iOS tinted: the lines in white on black
    gen_icon.py android out.svg   Android's adaptive foreground: the circle
                                  alone on nothing, inside the safe zone

The app draws the same circle itself (desktop/.../shell/Mark.tsx), to turn
it while it loads; the two keep the same geometry.
"""
import math
import os
import sys

C = 512
SQUIRCLE = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "squircle.path")).read().strip()
GLYPHS = "</>  { }  λ  ⌘  0 1  ⟨ ⟩  ;  #  ∑  ⋯  =>  0 1 1  { }  </>  λ  ⌘  ;  #  ∑  =>  " * 2


def pol(r, a):
    a = math.radians(a)
    return C + r * math.cos(a), C + r * math.sin(a)


def circle(r):
    return f"M{C - r},{C} a{r},{r} 0 1,1 {2 * r},0 a{r},{r} 0 1,1 {-2 * r},0"


def polygon(n, r, rot):
    return "M" + " L".join(f"{x:.1f},{y:.1f}" for x, y in (pol(r, rot + i * 360 / n) for i in range(n))) + " Z"


# The star in one stroke: from the top, every third of eight points.
_points = [pol(300, -90 + i * 45) for i in range(8)]
STAR = "M" + " L".join(f"{_points[(i * 3) % 8][0]:.1f},{_points[(i * 3) % 8][1]:.1f}" for i in range(9))
OCTAGON = polygon(8, 150, -90 + 22.5)


def esc(text):
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def circle_art(mono=False):
    """The magic circle, centred at (512, 512), its outer ring 350 across."""
    ink = "#fff" if mono else "url(#neon)"
    rune = "#fff" if mono else "#ffd2b4"
    lines = circle(350) + " " + circle(318) + " " + circle(170) + " " + STAR
    glow = "" if mono else f"""
<circle cx="{C}" cy="{C}" r="330" fill="#e2683f" opacity=".22" filter="url(#b90)"/>
<path d="{lines}" fill="none" stroke="{ink}" stroke-width="26" stroke-linejoin="round" opacity=".45" filter="url(#b18)"/>
<path d="{lines}" fill="none" stroke="{ink}" stroke-width="9" stroke-linejoin="round" opacity=".8" filter="url(#b5)"/>"""
    return f"""{glow}
<path d="{circle(350)}" fill="none" stroke="{ink}" stroke-width="7"/>
<path d="{circle(300)}" fill="none" stroke="{ink}" stroke-width="3" opacity=".7"/>
<text font-family="SF Mono, Menlo, monospace" font-size="30" font-weight="600" fill="{rune}" letter-spacing="6" opacity=".85"><textPath href="#runes">{esc(GLYPHS)}</textPath></text>
<path d="{STAR}" fill="none" stroke="{ink}" stroke-width="9" stroke-linejoin="round" stroke-linecap="round"/>
<path d="{circle(170)}" fill="none" stroke="{ink}" stroke-width="4" opacity=".65"/>
<path d="{OCTAGON}" fill="none" stroke="{ink}" stroke-width="5" opacity=".8"/>"""


DEFS = f"""<filter id="b5" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="5"/></filter>
<filter id="b18" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="18"/></filter>
<filter id="b90" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="90"/></filter>
<filter id="drop" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity=".35"/></filter>
<radialGradient id="bg" cx=".5" cy=".45" r=".85"><stop offset="0" stop-color="#1d1514"/><stop offset=".6" stop-color="#0d0a0a"/><stop offset="1" stop-color="#050404"/></radialGradient>
<linearGradient id="neon" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#ffe6d3"/><stop offset=".5" stop-color="#f6a073"/><stop offset="1" stop-color="#e06a40"/></linearGradient>
<path id="runes" d="{circle(325)}"/>
<clipPath id="sq"><path d="{SQUIRCLE}"/></clipPath>"""


def svg(body):
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>{DEFS}</defs>{body}</svg>\n'


def scaled(art, k):
    return f'<g transform="translate({C} {C}) scale({k}) translate({-C} {-C})">{art}</g>'


kind, out = sys.argv[1], sys.argv[2]
if kind == "macos":
    body = f"""<g filter="url(#drop)"><path d="{SQUIRCLE}" fill="#0d0a0a"/></g>
<g clip-path="url(#sq)"><rect width="1024" height="1024" fill="url(#bg)"/>{scaled(circle_art(), 0.82)}</g>
<path d="{SQUIRCLE}" fill="none" stroke="#fff" stroke-opacity=".12" stroke-width="2"/>"""
elif kind == "ios":
    body = f'<rect width="1024" height="1024" fill="url(#bg)"/>{circle_art()}'
elif kind == "tinted":
    body = f'<rect width="1024" height="1024" fill="#000"/>{circle_art(mono=True)}'
elif kind == "android":
    # The safe zone is the middle 61%: the outer ring just inside it.
    body = scaled(circle_art(), 0.86)
else:
    sys.exit(f"unknown kind: {kind}")
open(out, "w").write(svg(body))
