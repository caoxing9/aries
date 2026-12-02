"""Aries's icon: a magic circle of stars, drawn in warm neon on near-black.

Two rings, between them a ring of runes that are code (`</> { } λ ⌘ 0 1`),
inside them an eight-pointed star of one stroke ({8/3}: every third point,
eight times), an octagon and a small ring at its heart, the centre left
empty (the pole star's place, which the rings turn round).

    gen_icon.py KIND out.svg [THEME]   THEME: ember (the default) or another
                                       of THEMES; `gen_icon.py - - list` names them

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

# The icon's colours: each theme the same circle in another light. `bg` is
# the backdrop's radial gradient (centre, middle, edge), `neon` the lines'
# diagonal gradient, `rune` the code ring's ink, `glow` the haze behind it.
# Ember is the app's own; the others are the alternate icons people pick in
# Settings (mobile: expo-alternate-app-icons; desktop: the Dock's icon).
THEMES = {
    "ember": dict(bg=("#1d1514", "#0d0a0a", "#050404"), neon=("#ffe6d3", "#f6a073", "#e06a40"), rune="#ffd2b4", glow="#e2683f"),
    "arcane": dict(bg=("#1c1430", "#0d0a18", "#050409"), neon=("#f4e6ff", "#c18cff", "#8a4dff"), rune="#e3ccff", glow="#9a5cff"),
    "glacier": dict(bg=("#0f1d2a", "#070e16", "#030508"), neon=("#e8fbff", "#7fdcff", "#2f8fff"), rune="#c8efff", glow="#38bdf8"),
    "verdant": dict(bg=("#0e1d15", "#060f0a", "#020504"), neon=("#e6ffe9", "#74f0a0", "#1fb866"), rune="#c6f7d4", glow="#22c55e"),
    "aurum": dict(bg=("#1c170d", "#0d0b07", "#050403"), neon=("#fff6d8", "#f2c75a", "#c4871e"), rune="#ffe7a8", glow="#e0a526"),
    "synthwave": dict(bg=("#121838", "#090c1f", "#04050d"), neon=("#ff4fc8", "#ff6fae", "#38e1ff"), rune="#9ff0ff", glow="#ff3fb4"),
    "chrome": dict(bg=("#1a1c20", "#0b0c0e", "#030304"), neon=("#ffffff", "#c9d1dc", "#7d8896"), rune="#e6ebf2", glow="#9fb0c8"),
    # Slime: the circle as goo, dripping, glossy, a bubble or two in it.
    "slime": dict(bg=("#123a2a", "#0a1f17", "#04100b"), neon=("#eaffb0", "#8cf04a", "#2fbf5a"), rune="#d8ff9e", glow="#7cff4a", motif="slime"),
    "jelly": dict(bg=("#2c1240", "#170a24", "#0a0412"), neon=("#ffd6f4", "#ff7ad0", "#a05cff"), rune="#ffc6ee", glow="#ff5ec8", motif="slime"),
    # The ram: Aries's own sign (its horns) at the centre, its stars beside.
    "ram": dict(bg=("#2a1210", "#140807", "#070302"), neon=("#fff1d6", "#ffb347", "#ff5a36"), rune="#ffd9a8", glow="#ff6a2a", motif="ram"),
    "nightram": dict(bg=("#14204a", "#0a1029", "#040714"), neon=("#ffffff", "#bcd4ff", "#6f9bff"), rune="#cfe0ff", glow="#5b8cff", motif="ram"),
    "ivory": dict(bg=("#fffdf8", "#f4efe6", "#e6ddcf"), neon=("#5a3a2c", "#3a2620", "#1c1310"), rune="#5e4a40", glow="#c9b8a4", light=True),
}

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


def drips():
    """Goo hanging from the outer ring: a tongue, a drop under it, at a few angles below."""
    out = []
    for angle, length, width in ((62, 120, 30), (98, 175, 36), (128, 95, 26), (40, 70, 22), (152, 60, 20)):
        x, y = pol(350, angle)
        out.append(f'<path d="M{x - width:.1f},{y - 10:.1f} Q{x - width * .7:.1f},{y + length * .6:.1f} {x:.1f},{y + length:.1f} Q{x + width * .7:.1f},{y + length * .6:.1f} {x + width:.1f},{y - 10:.1f} Z"/>')
        out.append(f'<circle cx="{x:.1f}" cy="{y + length + width * 1.3:.1f}" r="{width * .55:.1f}"/>')
    return "".join(out)


def slime_art(theme, mono=False):
    """The circle in goo: its lines fat and melted together (the goo filter), dripping."""
    ink = "#fff" if mono else "url(#neon)"
    goo = f"""<g filter="url(#goo)" fill="{ink}">
<path d="{circle(350)}" fill="none" stroke="{ink}" stroke-width="30"/>
<path d="{STAR}" fill="none" stroke="{ink}" stroke-width="20" stroke-linejoin="round" stroke-linecap="round"/>
<path d="{circle(170)}" fill="none" stroke="{ink}" stroke-width="14"/>
{drips()}
</g>"""
    if mono:
        return goo
    bubbles = "".join(
        f'<circle cx="{x}" cy="{y}" r="{r}" fill="none" stroke="#fff" stroke-width="{max(2, r / 6):.0f}" opacity=".55"/>'
        f'<circle cx="{x - r * .35:.0f}" cy="{y - r * .35:.0f}" r="{r / 4:.0f}" fill="#fff" opacity=".7"/>'
        for x, y, r in ((420, 300, 22), (640, 400, 14), (560, 640, 18), (300, 560, 11), (700, 600, 9))
    )
    return f"""
<circle cx="{C}" cy="{C}" r="340" fill="{theme["glow"]}" opacity=".28" filter="url(#b90)"/>
<g opacity=".55" filter="url(#b18)">{goo}</g>
{goo}
<path d="M{C - 348},{C - 60} A352,352 0 0,1 {C - 60},{C - 348}" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" opacity=".75" filter="url(#b5)"/>
<path d="M{C - 345},{C - 80} A352,352 0 0,1 {C - 160},{C - 315}" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" opacity=".9"/>
<text font-family="SF Mono, Menlo, monospace" font-size="26" font-weight="700" fill="{theme["bg"][1]}" letter-spacing="6" opacity=".55"><textPath href="#runes2">{esc(GLYPHS)}</textPath></text>
{bubbles}"""


# Aries's sign: a stem rising to two horns curled outward.
RAM = (
    "M512,742 L512,452 "
    "M512,452 C512,340 452,282 382,288 C312,294 282,360 302,412 C318,452 362,466 392,448 "
    "M512,452 C512,340 572,282 642,288 C712,294 742,360 722,412 C706,452 662,466 632,448"
)
# Its stars (Hamal, Sheratan, Mesarthim, 41 Arietis), a bent line, beside the stem.
ARIES_STARS = [(606, 600, 13), (668, 626, 10), (704, 668, 8), (566, 572, 8)]


def ram_art(theme, mono=False):
    ink = "#fff" if mono else "url(#neon)"
    rune = "#fff" if mono else theme["rune"]
    stars = ARIES_STARS
    chain = "M" + " L".join(f"{x},{y}" for x, y, _ in [stars[3], stars[0], stars[1], stars[2]])
    sparks = "".join(
        f'<path d="M{x},{y - r * 2.2} L{x + r * .45},{y - r * .45} L{x + r * 2.2},{y} L{x + r * .45},{y + r * .45} L{x},{y + r * 2.2} L{x - r * .45},{y + r * .45} L{x - r * 2.2},{y} L{x - r * .45},{y - r * .45} Z" fill="{ink}"/>'
        for x, y, r in stars
    )
    ticks = " ".join(f"M{pol(300, a)[0]:.1f},{pol(300, a)[1]:.1f} L{pol(284, a)[0]:.1f},{pol(284, a)[1]:.1f}" for a in range(-90, 270, 30))
    glow = "" if mono else f"""
<circle cx="{C}" cy="{C}" r="330" fill="{theme["glow"]}" opacity=".24" filter="url(#b90)"/>
<path d="{circle(350)} {RAM}" fill="none" stroke="{ink}" stroke-width="44" stroke-linecap="round" opacity=".4" filter="url(#b18)"/>
<path d="{RAM}" fill="none" stroke="{ink}" stroke-width="30" stroke-linecap="round" opacity=".8" filter="url(#b5)"/>"""
    return f"""{glow}
<path d="{circle(350)}" fill="none" stroke="{ink}" stroke-width="7"/>
<path d="{circle(300)}" fill="none" stroke="{ink}" stroke-width="3" opacity=".7"/>
<path d="{ticks}" fill="none" stroke="{ink}" stroke-width="5" stroke-linecap="round" opacity=".8"/>
<text font-family="SF Mono, Menlo, monospace" font-size="30" font-weight="600" fill="{rune}" letter-spacing="6" opacity=".85"><textPath href="#runes">{esc(GLYPHS)}</textPath></text>
<path d="{chain}" fill="none" stroke="{ink}" stroke-width="2.5" opacity=".55" stroke-dasharray="2 7" stroke-linecap="round"/>
{sparks}
<path d="{RAM}" fill="none" stroke="{ink}" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"/>"""


def circle_art(theme, mono=False):
    """The magic circle, centred at (512, 512), its outer ring 350 across."""
    motif = theme.get("motif")
    if motif == "slime":
        return slime_art(theme, mono)
    if motif == "ram":
        return ram_art(theme, mono)
    ink = "#fff" if mono else "url(#neon)"
    rune = "#fff" if mono else theme["rune"]
    light = theme.get("light", False)
    lines = circle(350) + " " + circle(318) + " " + circle(170) + " " + STAR
    glow = "" if mono else f"""
<circle cx="{C}" cy="{C}" r="330" fill="{theme["glow"]}" opacity="{".35" if light else ".22"}" filter="url(#b90)"/>
<path d="{lines}" fill="none" stroke="{ink}" stroke-width="26" stroke-linejoin="round" opacity="{".12" if light else ".45"}" filter="url(#b18)"/>
<path d="{lines}" fill="none" stroke="{ink}" stroke-width="9" stroke-linejoin="round" opacity="{".25" if light else ".8"}" filter="url(#b5)"/>"""
    return f"""{glow}
<path d="{circle(350)}" fill="none" stroke="{ink}" stroke-width="7"/>
<path d="{circle(300)}" fill="none" stroke="{ink}" stroke-width="3" opacity=".7"/>
<text font-family="SF Mono, Menlo, monospace" font-size="30" font-weight="600" fill="{rune}" letter-spacing="6" opacity=".85"><textPath href="#runes">{esc(GLYPHS)}</textPath></text>
<path d="{STAR}" fill="none" stroke="{ink}" stroke-width="9" stroke-linejoin="round" stroke-linecap="round"/>
<path d="{circle(170)}" fill="none" stroke="{ink}" stroke-width="4" opacity=".65"/>
<path d="{OCTAGON}" fill="none" stroke="{ink}" stroke-width="5" opacity=".8"/>"""


def defs(theme):
    bg, neon = theme["bg"], theme["neon"]
    return f"""<filter id="b5" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="5"/></filter>
<filter id="b18" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="18"/></filter>
<filter id="b90" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="90"/></filter>
<filter id="drop" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity=".35"/></filter>
<radialGradient id="bg" cx=".5" cy=".45" r=".85"><stop offset="0" stop-color="{bg[0]}"/><stop offset=".6" stop-color="{bg[1]}"/><stop offset="1" stop-color="{bg[2]}"/></radialGradient>
<linearGradient id="neon" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="{neon[0]}"/><stop offset=".5" stop-color="{neon[1]}"/><stop offset="1" stop-color="{neon[2]}"/></linearGradient>
<path id="runes" d="{circle(325)}"/>
<clipPath id="sq"><path d="{SQUIRCLE}"/></clipPath>""" + (GOO if theme.get("motif") == "slime" else "")


# Lines blurred, then their edges made sharp again: they melt where they meet.
GOO = f"""<filter id="goo" x="-20%" y="-20%" width="140%" height="160%"><feGaussianBlur in="SourceGraphic" stdDeviation="12" result="b"/><feColorMatrix in="b" mode="matrix" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9" result="g"/><feComposite in="SourceGraphic" in2="g" operator="atop"/></filter>
<path id="runes2" d="{circle(350)}"/>"""


def svg(body, theme):
    return f'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><defs>{defs(theme)}</defs>{body}</svg>\n'


def scaled(art, k):
    return f'<g transform="translate({C} {C}) scale({k}) translate({-C} {-C})">{art}</g>'


kind, out = sys.argv[1], sys.argv[2]
name = sys.argv[3] if len(sys.argv) > 3 else "ember"
if name == "list":
    print(" ".join(THEMES))
    sys.exit()
if name == "motifs":  # the themes drawn as something else than the circle (a tinted icon of their own)
    print(" ".join(k for k, v in THEMES.items() if v.get("motif")))
    sys.exit()
theme = THEMES[name]
if kind == "macos":
    body = f"""<g filter="url(#drop)"><path d="{SQUIRCLE}" fill="{theme["bg"][1]}"/></g>
<g clip-path="url(#sq)"><rect width="1024" height="1024" fill="url(#bg)"/>{scaled(circle_art(theme), 0.82)}</g>
<path d="{SQUIRCLE}" fill="none" stroke="{"#000" if theme.get("light") else "#fff"}" stroke-opacity="{".08" if theme.get("light") else ".12"}" stroke-width="2"/>"""
elif kind == "ios":
    body = f'<rect width="1024" height="1024" fill="url(#bg)"/>{circle_art(theme)}'
elif kind == "tinted":
    body = f'<rect width="1024" height="1024" fill="#000"/>{circle_art(theme, mono=True)}'
elif kind == "android":
    # The safe zone is the middle 61%: the outer ring just inside it.
    body = scaled(circle_art(theme), 0.86)
else:
    sys.exit(f"unknown kind: {kind}")
open(out, "w").write(svg(body, theme))
