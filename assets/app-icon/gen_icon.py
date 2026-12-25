"""Aries's icon: a ram's horns, white on black, and the others people pick.

The app's own (`horns`) is two strokes from one foot, swelling as they rise
and curling in to their tips: the sign of Aries. See `horns_paths`.

The one before it, and still there to pick, is a magic circle of stars drawn
in neon on the night: two rings, between them a ring of runes that are code (`</> { } λ ⌘ 0 1`),
inside them an eight-pointed star of one stroke ({8/3}: every third point,
eight times), an octagon and a small ring at its heart, the centre left
empty (the pole star's place, which the rings turn round).

    gen_icon.py KIND out.svg [THEME]   THEME: horns (the default) or another
                                       of THEMES; `gen_icon.py - - list` names them
    gen_icon.py - - horns              the horns' paths, as packages/core/src/mark.ts
                                       and the Live Activity's Swift have them

    gen_icon.py macos   out.svg   the macOS icon: the squircle, its shadow
    gen_icon.py ios     out.svg   iOS / Expo: full bleed (the system masks it)
    gen_icon.py tinted  out.svg   iOS tinted: the lines in white on black
    gen_icon.py android out.svg   Android's adaptive foreground: the circle
                                  alone on nothing, inside the safe zone

The app draws the same circle itself (desktop/.../shell/Mark.tsx), to turn
it while it loads; the two keep the same geometry.
"""
import json
import math
import os
import sys

# The icon's colours: each theme the same circle in another light. `bg` is
# the backdrop's radial gradient (centre, middle, edge), `neon` the lines'
# diagonal gradient, `rune` the code ring's ink, `glow` the haze behind it.
# Horns is the app's own; the others are the alternate icons people pick in
# Settings (mobile: expo-alternate-app-icons; desktop: the Dock's icon).
THEMES = {
    # The ram's horns, white on black: `bg` runs straight down here (`down`).
    "horns": dict(bg=("#3a3b41", "#28292d", "#17171a"), neon=("#ffffff", "#ffffff", "#ffffff"), rune="#ffffff", glow="#ffffff", motif="horns", down=True, android=0.62),
    "ember": dict(bg=("#1d1514", "#0d0a0a", "#050404"), neon=("#ffe6d3", "#f6a073", "#e06a40"), rune="#ffd2b4", glow="#e2683f"),
    "synthwave": dict(bg=("#121838", "#090c1f", "#04050d"), neon=("#ff4fc8", "#ff6fae", "#38e1ff"), rune="#9ff0ff", glow="#ff3fb4"),
    # Slime: the circle as goo, dripping, glossy, a bubble or two in it.
    "slime": dict(bg=("#123a2a", "#0a1f17", "#04100b"), neon=("#eaffb0", "#8cf04a", "#2fbf5a"), rune="#d8ff9e", glow="#7cff4a", motif="slime"),
    "jelly": dict(bg=("#2c1240", "#170a24", "#0a0412"), neon=("#ffd6f4", "#ff7ad0", "#a05cff"), rune="#ffc6ee", glow="#ff5ec8", motif="slime"),
    # Inky: the pet (assets/pet) as a dark glass jelly, the ember's light behind it.
    "inky": dict(bg=("#1d1514", "#0d0a0a", "#050404"), neon=("#ffe6d3", "#f6a073", "#e06a40"), rune="#ffd2b4", glow="#e2683f", motif="jelly"),
    # Lotus: a lotus seen from above, rings of pearly iridescent petals round a coral heart, the outermost glass, a haze
    # of blue light behind. It fills more of the square than the circle does, so Android's foreground is drawn smaller.
    "lotus": dict(bg=("#0a1130", "#050819", "#010207"), neon=("#ffe9c0", "#e6dcff", "#a9e6ff"), rune="#ffc45e", glow="#2a47d8", motif="lotus", android=0.7),
    "ivory": dict(bg=("#fffdf8", "#f4efe6", "#e6ddcf"), neon=("#5a3a2c", "#3a2620", "#1c1310"), rune="#5e4a40", glow="#c9b8a4", light=True),
    # Suspenders: seen from behind, a white Y on a black top, buttoned to a grey waist. It fills the square to its
    # edges (the top is the backdrop), so Android's foreground is drawn small enough for the launcher's mask to
    # show the whole Y.
    "suspenders": dict(bg=("#1c1c1f", "#121214", "#0a0a0b"), neon=("#f2f1ed", "#a3a3a8", "#ff7a1a"), rune="#ff7a1a", glow="#ff7a1a", motif="suspenders", android=0.66),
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


# The jelly's body: round shoulders, a belly sagging onto a flat footprint.
JELLY = ("M512,290 C682,290 802,410 814,570 C824,700 762,782 662,790 L362,790 "
         "C262,782 200,700 210,570 C222,410 342,290 512,290 Z")
JELLY_FACE = (
    "M392,590 Q425,550 458,590 M566,590 Q599,550 632,590"  # eyes, smiling shut
    " M486,640 Q512,664 538,640"  # mouth
)
SPARKS = "M790,300 l8,22 22,8 -22,8 -8,22 -8,-22 -22,-8 22,-8z M230,380 l5,14 14,5 -14,5 -5,14 -5,-14 -14,-5 14,-5z"


def jelly_art(theme, mono=False):
    """The pet as jelly: dark glass, thicker (darker) at its edge, the floor's light in its belly,
    the sky in its top, a window's highlight; on the floor the light through it, and its shadow."""
    if mono:
        return f"""<path d="{JELLY}" fill="none" stroke="#fff" stroke-width="14"/>
<path d="{JELLY_FACE}" fill="none" stroke="#fff" stroke-width="22" stroke-linecap="round"/>
<path d="M297,520 C297,410 362,335 452,318" fill="none" stroke="#fff" stroke-width="26" stroke-linecap="round" opacity=".7"/>
<path d="{SPARKS}" fill="#fff"/>"""
    rim, light = theme["neon"][1], theme["neon"][0]
    bubbles = "".join(
        f'<circle cx="{x}" cy="{y}" r="{r}" fill="none" stroke="#ffcfb0" stroke-opacity=".5" stroke-width="2"/>'
        f'<circle cx="{x - r * .35:.1f}" cy="{y - r * .4:.1f}" r="{r * .28:.1f}" fill="#fff" opacity=".85"/>'
        for x, y, r in ((640, 440, 12), (380, 470, 8), (560, 720, 7))
    )
    return f"""<defs>
<radialGradient id="j-fill" cx=".5" cy=".78" r=".75"><stop offset="0" stop-color="#5a3a4e"/><stop offset=".45" stop-color="#2a1b2c"/><stop offset="1" stop-color="#140d17"/></radialGradient>
<linearGradient id="j-sheen" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".55"/><stop offset=".55" stop-color="#fff" stop-opacity="0"/></linearGradient>
<linearGradient id="j-spec" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset="1" stop-color="#fff" stop-opacity=".15"/></linearGradient>
<linearGradient id="j-bounce" x1="0" y1="0" x2="0" y2="1"><stop offset=".55" stop-color="#ffb98f" stop-opacity="0"/><stop offset="1" stop-color="#ffb98f"/></linearGradient>
<radialGradient id="j-caus" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="{rim}" stop-opacity=".9"/><stop offset=".5" stop-color="{rim}" stop-opacity=".35"/><stop offset="1" stop-color="{rim}" stop-opacity="0"/></radialGradient>
<clipPath id="j-clip"><path d="{JELLY}"/></clipPath>
<filter id="b4" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="4"/></filter>
<filter id="b12" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="12"/></filter>
<filter id="b30" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="30"/></filter>
<filter id="b80" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="80"/></filter>
</defs>
<circle cx="512" cy="560" r="300" fill="{theme["glow"]}" opacity=".45" filter="url(#b80)"/>
<ellipse cx="512" cy="800" rx="360" ry="70" fill="url(#j-caus)" filter="url(#b12)"/>
<ellipse cx="512" cy="792" rx="250" ry="16" fill="#000" opacity=".7" filter="url(#b12)"/>
<g clip-path="url(#j-clip)">
<path d="{JELLY}" fill="url(#j-fill)"/>
<path d="{JELLY}" fill="none" stroke="#050307" stroke-width="110" opacity=".75" filter="url(#b30)"/>
{bubbles}
<path d="{JELLY}" fill="none" stroke="url(#j-bounce)" stroke-width="50" opacity=".9" filter="url(#b12)"/>
<ellipse cx="490" cy="360" rx="230" ry="150" fill="url(#j-sheen)" filter="url(#b12)"/>
<path d="{JELLY_FACE}" fill="none" stroke="{light}" stroke-width="22" stroke-linecap="round"/>
<ellipse cx="372" cy="648" rx="44" ry="24" fill="#ff7a6a" opacity=".55" filter="url(#b12)"/>
<ellipse cx="652" cy="648" rx="44" ry="24" fill="#ff7a6a" opacity=".55" filter="url(#b12)"/>
</g>
<path d="{JELLY}" fill="none" stroke="#ffb98f" stroke-width="3" opacity=".55"/>
<path d="M297,520 C297,410 362,335 452,318" fill="none" stroke="url(#j-spec)" stroke-width="34" stroke-linecap="round" filter="url(#b4)"/>
<ellipse cx="662" cy="380" rx="22" ry="14" transform="rotate(35 662 380)" fill="#fff" opacity=".85" filter="url(#b4)"/>
<path d="{SPARKS}" fill="{theme["rune"]}"/>"""


# The lotus, seen from above: rings of pearly petals, each with a sheen of its own (no two neighbours shine
# alike), gold at its middle under a milky veil, creased and lit on one side, its rim lit from within
# (frosted glass), edged in rose gold over a dark contour; round a coral heart; the ring before the last
# half clear, the last one glass; behind it a haze of blue light. Grown, not ruled: every ring and petal a
# little off its place. The same geometry, numbers and colours as @aries/core/mark's LOTUS_* (LOTUS_FULL,
# LOTUS_GLOW, lotusGradients, lotusFlower), which draws it growing.
# Each ring, outer to inner: petals, its roots' distance from the heart, length, half-width, turned, kind.
LOTUS_RINGS = (
    (20, 252, 208, 52, 0, "glass"), (20, 204, 184, 47, 9, "half"), (20, 156, 168, 42, 0, "petal"),
    (16, 110, 150, 42, 11.25, "petal"), (16, 68, 130, 34, 0, "petal"), (12, 30, 112, 31, 15, "petal"),
    (12, 0, 94, 22, 0, "core"), (8, 0, 60, 19, 22.5, "core"),
)
LOTUS_SEED = 7
LOTUS_SHEENS = 7
LOTUS = dict(
    pearl=((0, "#f2cf9c", 1), (.22, "#fff3de", 1), (.55, "#ffffff", 1), (1, "#f3eeff", 1)),
    edge=("#8a4a2a", "#d8975a", "#ffe9c0"), edge2="#fff6dc", inlay=("#c7b0ff", "#9fefff"), inlay_line="#b5742c",
    rainbow=("#5fe6ff", "#a488ff", "#ff86cc", "#ffe45e", "#84ffc4", "#74a2ff", "#ffa870"),
    gold=((0, "#ffc45e", .75), (.45, "#ffdc9a", .45), (1, "#ffffff", 0)),
    glass=((0, "#7f6dff", .6), (.45, "#8fbcff", .34), (1, "#e4f4ff", .2)), glass_edge=("#a493ff", "#cfe0ff", "#ffffff"),
    core=((0, "#ff5630", 1), (.6, "#ff8a62", 1), (1, "#ffc8ac", 1)), core_edge="#ffe6d2",
    haze="#2a47d8", haze2="#5a7cff", shadow="rgba(3,2,20,.8)", contour="#1c0f3a", occl="#5a2a9a", shade="#4530c8",
)
BANDS = (.9, .3, .8, .15, .85, .45)


def lehmer(seed):
    """The same numbers every time, as mark.ts's: the icon's flower is the app's."""
    state = [seed]

    def rnd():
        state[0] = state[0] * 16807 % 2147483647
        return state[0] / 2147483647
    return rnd


def petal(length, width):
    """A petal on (0, 0), its point `length` up: a teardrop, full below its middle, drawn in to a point."""
    L, w = length, width
    return (f"M0,0 C{.55 * w:.1f},{-.02 * L:.1f} {1.08 * w:.1f},{-.2 * L:.1f} {w:.1f},{-.44 * L:.1f} "
            f"C{.94 * w:.1f},{-.68 * L:.1f} {.3 * w:.1f},{-.8 * L:.1f} 0,{-L:.1f} "
            f"C{-.3 * w:.1f},{-.8 * L:.1f} {-.94 * w:.1f},{-.68 * L:.1f} {-w:.1f},{-.44 * L:.1f} "
            f"C{-1.08 * w:.1f},{-.2 * L:.1f} {-.55 * w:.1f},{-.02 * L:.1f} 0,0 Z")


def inlay(L, w):
    """Drawn on a petal, the icon's alone (too fine for the mark): a tongue of flame at its middle, veins along its curve."""
    y0 = -.3 * L
    tongue = (f"M0,{y0:.1f} C{.3 * w:.1f},{y0 - .16 * L:.1f} {.26 * w:.1f},{y0 - .34 * L:.1f} {.02 * w:.1f},{y0 - .5 * L:.1f} "
              f"C{-.14 * w:.1f},{y0 - .4 * L:.1f} {-.3 * w:.1f},{y0 - .2 * L:.1f} 0,{y0:.1f} Z")
    vein = lambda d, k: (f"M{d * .06 * w:.1f},{-.08 * L:.1f} C{d * k * .9 * w:.1f},{-.2 * L:.1f} "
                         f"{d * k * 1.15 * w:.1f},{-.5 * L:.1f} {d * k * .5 * w:.1f},{-(.74 + .1 * (1 - k)) * L:.1f}")
    return tongue, " ".join((vein(1, .62), vein(-1, .62), vein(1, .3), vein(-1, .3)))


def lotus_rings():
    """Each ring's (n, base, L, w, kind, petals), a petal its (angle, lean, sx, sy, sheen x, sheen y)."""
    rnd = lehmer(LOTUS_SEED)
    for _ in range(LOTUS_SHEENS * 2):  # the sheens' own numbers come first (lotus_gradients)
        rnd()
    drift = lambda by: (rnd() - .5) * 2 * by
    rings = []
    for n, base, L, w, turn, kind in LOTUS_RINGS:
        k = .5 if kind == "core" else 1
        off = drift(2) if kind == "core" else drift(360 / n / 8)
        petals = []
        for i in range(n):
            angle = turn + off + i * 360 / n + drift(26 / n * k)
            lean, sx, sy = drift(2.4 * k), 1 + drift(.04 * k), 1 + drift(.045 * k)
            petals.append((angle, lean, sx, sy, int(rnd() * LOTUS_SHEENS), int(rnd() * LOTUS_SHEENS)))
        rings.append((n, base, L, w, kind, petals))
    return rings


def lotus_gradients():
    P = LOTUS
    stops = lambda s: "".join(f'<stop offset="{o:g}" stop-color="{c}" stop-opacity="{a:g}"/>' for o, c, a in s)
    line = lambda i, s, box="0 1 0 0": '<linearGradient id="l{}" x1="{}" y1="{}" x2="{}" y2="{}">{}</linearGradient>'.format(i, *box.split(), stops(s))
    disc = lambda i, s, cx=.5, cy=.5, r=.5: f'<radialGradient id="l{i}" cx="{cx:g}" cy="{cy:g}" r="{r:g}">{stops(s)}</radialGradient>'
    thirds = lambda c: [(i / 2, col, 1) for i, col in enumerate(c)]
    white = lambda s: [(o, "#ffffff", a) for o, a in s]
    sh = P["shade"]
    out = [
        line("pearl", P["pearl"]), line("edge", thirds(P["edge"])), line("core", P["core"]),
        line("glass", P["glass"]), line("glass-edge", thirds(P["glass_edge"])), line("inlay", ((0, P["inlay"][0], 1), (1, P["inlay"][1], 1))),
        disc("gold", P["gold"], cy=.6),
        line("occl", ((0, P["occl"], .5), (.4, P["occl"], .22), (.7, P["occl"], 0))),
        line("fold", ((0, sh, .26), (.16, sh, 0), (.3, "#ffffff", 0), (.485, "#ffffff", .55), (.5, "#ffffff", .1),
                      (.515, sh, .24), (.8, sh, .07), (1, sh, .32)), "0 0 1 0"),
        line("tip", white(((0, 0), (.6, 0), (1, .55)))), line("rim", white(((0, 0), (.5, .3), (1, .9)))),
        disc("gloss", white(((0, .5), (1, 0)))), disc("spark", white(((0, .9), (1, 0)))),
        disc("haze", ((0, P["haze"], .75), (.62, P["haze"], .5), (1, P["haze"], 0))),
        disc("haze2", ((0, P["haze2"], .85), (.6, P["haze2"], .4), (1, P["haze2"], 0))),
        disc("heart", ((0, "#ffffff", 1), (.3, "#fffbe8", 1), (.6, "#ffe2a8", .85), (1, "#ffb070", 0))),
    ]
    rnd = lehmer(LOTUS_SEED)
    for k in range(LOTUS_SHEENS):
        color = lambda m: P["rainbow"][(k * 3 + m) % len(P["rainbow"])]
        at = math.radians(k * 47 + 20)
        dx, dy = .5 * math.cos(at), .5 * math.sin(at)
        bands = [(o / 5, color(m), BANDS[(m + k) % len(BANDS)]) for m, o in enumerate(range(6))]
        out.append(line(f"x{k}", bands, f"{.5 - dx:.3f} {.5 - dy:.3f} {.5 + dx:.3f} {.5 + dy:.3f}"))
        out.append(disc(f"y{k}", ((0, color(4), .85), (.45, color(6), .5), (1, color(1), 0)), .15 + .7 * rnd(), .12 + .55 * rnd(), .6))
    return "".join(out)


def lotus_art(theme, mono=False):
    P = LOTUS
    rings = lotus_rings()
    place = lambda base, p: (f'translate({C} {C}) rotate({p[0]:.2f}) translate(0 {-base}) '
                             f'rotate({p[1]:.2f}) scale({p[2]:.3f} {p[3]:.3f})')
    if mono:
        # White lines on black: each petal's outline over the ring under it, the glass ring fainter, the heart white.
        out = []
        for idx, (n, base, L, w, kind, petals) in enumerate(rings):
            look = {"glass": 'fill="#000" stroke="#fff" stroke-width="4" opacity=".55"',
                    "core": 'fill="#fff" stroke="#000" stroke-width="4"'}.get(kind, 'fill="#000" stroke="#fff" stroke-width="6"')
            out.append(f'<g {look} stroke-linejoin="round">' + "".join(f'<path d="{petal(L, w)}" transform="{place(base, p)}"/>' for p in petals) + "</g>")
        return "".join(out)
    defs, body = [lotus_gradients()], []
    for idx, (n, base, L, w, kind, petals) in enumerate(rings):
        shape = f"ld{idx}"
        defs.append(f'<path id="{shape}" d="{petal(L, w)}"/><clipPath id="lc{idx}"><use href="#{shape}"/></clipPath>')
        fill = lambda g, extra="": f'<use href="#{shape}" fill="url(#l{g})"{extra}/>'
        line = lambda stroke, width, extra="": f'<use href="#{shape}" fill="none" stroke="{stroke}" stroke-width="{width:g}" stroke-linejoin="round"{extra}/>'
        veil = lambda o: f'<use href="#{shape}" fill="#fff" opacity="{o}"/>'
        # Frosted: lit from within its rim (light fading inward from the edge), a soft gloss on its lit side.
        lit = lambda k: f'<g clip-path="url(#lc{idx})">' + "".join(line("#fff", sw * w, f' opacity="{o * k:.2f}"') for sw, o in ((.8, .08), (.56, .1), (.34, .13), (.18, .17))) + "</g>"
        gloss = f'<ellipse cx="{-.4 * w:.1f}" cy="{-.5 * L:.1f}" rx="{.34 * w:.1f}" ry="{.25 * L:.1f}" fill="url(#lgloss)"/>'
        rim = lambda extra="": f'<path d="{petal(L * .88, w * .74)}" fill="none" stroke="url(#lrim)" transform="translate(0 {-.05 * L:.1f})"{extra}/>'
        tongue, veins = inlay(L, w)
        if kind == "core":
            under = line(P["contour"], 11, ' opacity=".45"') + fill("core")
            over = fill("fold") + line(P["core_edge"], 2.4)
        elif kind == "glass":
            under = fill("glass")
            over = (veil(.1) + fill("fold", ' opacity=".55"') + fill("tip", ' opacity=".7"') + lit(1.3) + gloss
                    + f'<path d="{veins}" fill="none" stroke="{P["glass_edge"][2]}" stroke-width="1.4" stroke-linecap="round" opacity=".45"/>'
                    + rim(' stroke-width="1.6" opacity=".7"') + line("url(#lglass-edge)", 3.2, ' opacity=".9"'))
        else:
            under = line(P["contour"], 11, ' opacity=".8"') + fill("pearl", ' opacity=".82"' if kind == "half" else "")
            over = (fill("gold") + veil(.16) + fill("occl")
                    + f'<path d="{tongue}" fill="url(#linlay)" fill-opacity=".3" stroke="{P["inlay_line"]}" stroke-width="2" stroke-linejoin="round" stroke-opacity=".55"/>'
                    + f'<path d="{veins}" fill="none" stroke="{P["inlay_line"]}" stroke-width="1.6" stroke-linecap="round" opacity=".5"/>'
                    + fill("fold", ' opacity=".8"') + fill("tip") + lit(1) + gloss
                    # Inside the rim: a line of shade, then one of light, so the edge reads as a raised lip.
                    + f'<path d="{petal(L * .93, w * .86)}" fill="none" stroke="{P["shade"]}" stroke-width="3" opacity=".24" transform="translate(0 {-.03 * L:.1f})"/>'
                    + rim(' stroke-width="2"')
                    + f'<path d="M0,{-.1 * L:.1f} L0,{-.97 * L:.1f}" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity=".55"/>'
                    + f'<circle cx="0" cy="{-.95 * L:.1f}" r="8" fill="url(#lspark)" opacity=".7"/>'
                    + line("url(#ledge)", 5) + line(P["edge2"], 1.5, ' opacity=".95"'))
        defs.append(f'<g id="lu{idx}">{under}</g><g id="lo{idx}">{over}</g>')
        sheen = ' opacity=".6"' if kind == "glass" else ""
        drawn = []
        for p in petals:
            sheens = "" if kind == "core" else fill(f"x{p[4]}", sheen) + fill(f"y{p[5]}", sheen)
            drawn.append(f'<g transform="{place(base, p)}"><use href="#lu{idx}"/>{sheens}<use href="#lo{idx}"/></g>')
        shadow = "" if kind == "glass" else f' style="filter:drop-shadow(0 12px 12px {P["shadow"]})"'
        body.append(f'<g{shadow}>{"".join(drawn)}</g>')
    return f"""<defs>{"".join(defs)}</defs>
<circle cx="{C}" cy="{C}" r="545" fill="url(#lhaze)"/><circle cx="{C}" cy="{C}" r="470" fill="url(#lhaze2)"/>
{"".join(body)}
<circle cx="{C}" cy="{C}" r="64" fill="url(#lheart)"/>"""


# The suspenders' back: the straps come over the shoulders (off the square's top corners), meet in the middle
# of the back under a patch of leather and go down as one to the waist, where a button holds it, a basketball; under
# it the trousers, grey, their band stitched, their seam down the middle. Stitched along their edges, a little
# shadow under them. The app draws whoever wears them whole, swaying
# (@aries/core/mark's SWAY_*).
SUSPENDERS = dict(
    strap=("#ffffff", "#e9e9ee"), stitch="#c3c4cc", leather=("#93949d", "#6a6b74"), leather_stitch="#c9cad1",
    band=("#b3b5be", "#a3a5af"), cloth=("#c9cad1", "#b4b6bf"), seam="#9c9ea8",
    button=("#ffa45c", "#ee6410"), thread="#8f3d0a", join=(512, 444), waist_y=751, band_h=74, width=85,
)


def ball_lines(cx, cy, r, turn=-18):
    """A basketball's lines on a ball at (cx, cy): its two seams crossing, a curve each side, turned a little
    (as @aries/core/mark's SWAY_BALL_LINES)."""
    a = math.radians(turn)
    at = lambda x, y: f"{cx + r * (x * math.cos(a) - y * math.sin(a)):.1f},{cy + r * (x * math.sin(a) + y * math.cos(a)):.1f}"
    return (f"M{at(0, -1)} L{at(0, 1)} M{at(-1, 0)} L{at(1, 0)} "
            f"M{at(-.7, -.71)} Q{at(-.22, 0)} {at(-.7, .71)} M{at(.7, -.71)} Q{at(.22, 0)} {at(.7, .71)}")


def suspenders_art(theme, mono=False):
    """The Y on the top (the backdrop), the waist under it. The straps and the waist run on past the square,
    so drawn smaller (the Mac's squircle, Android's foreground) they still reach its edges."""
    S = SUSPENDERS
    jx, jy = S["join"]
    wy, bh, w = S["waist_y"], S["band_h"], S["width"]
    far = 3  # how many times their length in the square the straps and the waist go on
    tip = lambda side: (jx + side * 358 * far, jy - 538 * far)
    arms = " ".join(f"M{tip(side)[0]},{tip(side)[1]} L{jx},{jy}" for side in (-1, 1))
    stem = f"M{jx},{jy - 20} V{wy + 17}"
    wide = f'x="{-1024 * far}" width="{1024 * (2 * far + 1)}"'
    if mono:
        # White on black: the Y, the waist a grey under it, the button a ring.
        return (f'<rect {wide} y="{wy}" height="{1024 * far}" fill="#fff" opacity=".4"/>'
                f'<path d="{arms} {stem}" fill="none" stroke="#fff" stroke-width="{w}"/>'
                f'<circle cx="{jx}" cy="{wy + 26}" r="64" fill="#000"/>'
                f'<path d="{ball_lines(jx, wy + 26, 64)}" fill="none" stroke="#fff" stroke-width="9"/>'
                f'<circle cx="{jx}" cy="{wy + 26}" r="64" fill="none" stroke="#fff" stroke-width="21"/>')

    def beside(side, by):
        """An arm's line, moved `by` across it."""
        (x, y), n = tip(side), math.hypot(358, 538)
        dx, dy = 538 / n * by, side * 358 / n * by
        return f"M{x + dx:.1f},{y + dy:.1f} L{jx + dx:.1f},{jy + dy:.1f}"

    inset = w / 2 - 13
    stitches = " ".join(beside(side, by) for side in (-1, 1) for by in (-inset, inset))
    stitches += f" M{jx - inset},{jy} V{wy - 30} M{jx + inset},{jy} V{wy - 30}"
    shield = f"M{jx - 70},{jy - 58} L{jx + 70},{jy - 58} L{jx},{jy + 104} Z"
    shield_in = f"M{jx - 46},{jy - 40} L{jx + 46},{jy - 40} L{jx},{jy + 66} Z"
    darts = " ".join(f"M{jx + side * 250},{wy + bh} L{jx + side * 266},{wy + bh + 130}" for side in (-1, 1))
    loops = "".join(f'<rect x="{jx + side * 300 - 17}" y="{wy - 8}" width="34" height="{bh + 16}" rx="9" fill="url(#s-band)" stroke="{S["seam"]}" stroke-width="4"/>' for side in (-1, 1))
    by, br = wy + 26, 64  # the button's middle and radius
    grad = lambda name, a, b: f'<linearGradient id="s-{name}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{a}"/><stop offset="1" stop-color="{b}"/></linearGradient>'
    return f"""<defs>
{grad("leather", *S["leather"])}{grad("band", *S["band"])}
<linearGradient id="s-strap" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="{wy}"><stop offset="0" stop-color="{S["strap"][0]}"/><stop offset="1" stop-color="{S["strap"][1]}"/></linearGradient>
<linearGradient id="s-cloth" gradientUnits="userSpaceOnUse" x1="0" y1="{wy}" x2="0" y2="1024"><stop offset="0" stop-color="{S["cloth"][0]}"/><stop offset="1" stop-color="{S["cloth"][1]}"/></linearGradient>
<radialGradient id="s-button" cx=".36" cy=".3" r=".8"><stop offset="0" stop-color="{S["button"][0]}"/><stop offset="1" stop-color="{S["button"][1]}"/></radialGradient>
<filter id="s-soft" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="14"/></filter>
</defs>
<ellipse cx="{jx}" cy="250" rx="560" ry="300" fill="#fff" opacity=".06" filter="url(#b90)"/>
<path d="{arms} {stem}" fill="none" stroke="#000" stroke-width="{w + 6}" opacity=".6" filter="url(#s-soft)" transform="translate(0 16)"/>
<rect {wide} y="{wy - 26}" height="60" fill="#000" opacity=".5" filter="url(#s-soft)"/>
<rect {wide} y="{wy}" height="{1024 * far}" fill="url(#s-cloth)"/>
<path d="M{jx},{wy + bh} V{1024 * far} {darts}" fill="none" stroke="{S["seam"]}" stroke-width="7" stroke-linecap="round"/>
<rect {wide} y="{wy}" height="{bh}" fill="url(#s-band)"/>
<path d="M{-1024 * far},{wy + 2} H{1024 * (far + 1)}" fill="none" stroke="#fff" stroke-width="4" opacity=".55"/>
<path d="M{-1024 * far},{wy + bh} H{1024 * (far + 1)}" fill="none" stroke="{S["seam"]}" stroke-width="5"/>
<path d="M{-1024 * far},{wy + bh - 16} H{1024 * (far + 1)}" fill="none" stroke="{S["cloth"][0]}" stroke-width="4" stroke-dasharray="16 12"/>
{loops}
<path d="{arms} {stem}" fill="none" stroke="url(#s-strap)" stroke-width="{w}"/>
<path d="{stitches}" fill="none" stroke="{S["stitch"]}" stroke-width="4" stroke-dasharray="16 12"/>
<path d="{shield}" fill="#000" stroke="#000" stroke-width="34" stroke-linejoin="round" opacity=".45" filter="url(#s-soft)" transform="translate(0 12)"/>
<path d="{shield}" fill="url(#s-leather)" stroke="url(#s-leather)" stroke-width="30" stroke-linejoin="round"/>
<path d="{shield_in}" fill="none" stroke="{S["leather_stitch"]}" stroke-width="4" stroke-linejoin="round" stroke-dasharray="12 10" opacity=".9"/>
<circle cx="{jx}" cy="{by + 10}" r="70" fill="#000" opacity=".35" filter="url(#s-soft)"/>
<circle cx="{jx}" cy="{by}" r="{br}" fill="url(#s-button)"/>
<path d="{ball_lines(jx, by, br)}" fill="none" stroke="{S["thread"]}" stroke-width="7"/>
<circle cx="{jx}" cy="{by}" r="{br}" fill="none" stroke="{theme["bg"][1]}" stroke-width="18"/>
<path d="M{jx - 42},{by - 14} A44,44 0 0,1 {jx - 8},{by - 43}" fill="none" stroke="#fff" stroke-width="7" stroke-linecap="round" opacity=".5"/>"""


# The horns. One horn is a line whose bend only ever grows: nearly straight up from the foot, over, and in to its
# tip, 345 degrees round in all. It is drawn as a band along that line, thin at the foot, full at the crown, thin
# again at the tip; the other horn is its mirror. The two fill the 1024 square; the icon draws them smaller.
HORNS = dict(turn=345, start=-89, half=430, foot=40, crown=166, tip=58, crown_at=0.54, steps=600)
HORNS_IN_ICON = 0.732  # their size on the icon, of the square's
HORNS_DROP = 22  # and how far below the middle they sit: their weight is all at the top


def smoothstep(t):
    t = min(1, max(0, t))
    return t * t * (3 - 2 * t)


def horn_line():
    """The right horn's middle line: points from the foot to the tip, the drawing's middle at 512."""
    H, n = HORNS, HORNS["steps"]
    bend = [0.05 + smoothstep(((i + 0.5) / n - 0.16) / 0.46) * math.exp((i + 0.5) / n) for i in range(n)]
    total, turned, line = sum(bend), 0, [(0, 0)]
    for b in bend:
        a = math.radians(H["start"] + H["turn"] * (turned + b / 2) / total)
        turned += b
        line.append((line[-1][0] + math.cos(a), line[-1][1] + math.sin(a)))
    k = H["half"] / max(x for x, _ in line)
    height = -min(y for _, y in line) * k
    return [(C + x * k, C + height / 2 + y * k) for x, y in line]


def through(points, at):
    """Bezier curves through `points[i] for i in at`, along the way the line goes there."""
    def way(i):
        (x0, y0), (x1, y1) = points[max(0, i - 1)], points[min(len(points) - 1, i + 1)]
        d = math.hypot(x1 - x0, y1 - y0)
        return (x1 - x0) / d, (y1 - y0) / d

    out = []
    for i, j in zip(at, at[1:]):
        third = sum(math.dist(points[k], points[k + 1]) for k in range(min(i, j), max(i, j))) / 3
        (ax, ay), (bx, by), s = way(i), way(j), 1 if j > i else -1
        (x0, y0), (x1, y1) = points[i], points[j]
        out.append(((x0 + s * ax * third, y0 + s * ay * third), (x1 - s * bx * third, y1 - s * by * third), (x1, y1)))
    return out


def round_end(a, b):
    """Half a circle from `a` to `b`, bulging to the left of the way from the one to the other."""
    k = 0.5523
    mx, my, hx, hy = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (b[0] - a[0]) / 2, (b[1] - a[1]) / 2
    ox, oy = hy, -hx
    top = (mx + ox, my + oy)
    return [
        ((a[0] + ox * k, a[1] + oy * k), (top[0] - hx * k, top[1] - hy * k), top),
        ((top[0] + hx * k, top[1] + hy * k), (b[0] + ox * k, b[1] + oy * k), b),
    ]


def path_of(start, curves, side=1, closed=True):
    at = lambda p: f"{C + side * (p[0] - C):.1f},{p[1]:.1f}"
    return f"M{at(start)} C" + " ".join(at(p) for curve in curves for p in curve) + (" Z" if closed else "")


def horns_paths(thicker=1.0):
    """The two horns' outline; the line down their middle, running a little past both ends, to be drawn along; the
    same line as far as nineteen twentieths of the way, for a brush too wide to go on to the tip; and the whole line's length. `thicker`, for a drawing a few pixels across: the foot grows twice as much
    as the crown, the tip not at all, to stay clear of the foot."""
    H, line, n = HORNS, horn_line(), HORNS["steps"]
    foot, crown, tip = H["foot"] * thicker**2, H["crown"] * thicker, H["tip"]
    long = [0]
    for a, b in zip(line, line[1:]):
        long.append(long[-1] + math.dist(a, b))

    def wide(t):
        m = H["crown_at"]
        return foot + (crown - foot) * smoothstep(t / m) if t < m else tip + (crown - tip) * (1 - smoothstep((t - m) / (1 - m)))

    sides = ([], [])
    for i, (x, y) in enumerate(line):
        (x0, y0), (x1, y1) = line[max(0, i - 1)], line[min(n, i + 1)]
        d, w = math.hypot(x1 - x0, y1 - y0), wide(long[i] / long[-1]) / 2
        for side, s in zip(sides, (1, -1)):
            side.append((x - s * (y1 - y0) / d * w, y + s * (x1 - x0) / d * w))
    right, left = sides
    # One outline for the two, with nothing drawn over anything (where two shapes overlap, some renderers leave a hole):
    # from the notch between the crowns, where the horn's left side comes over the middle, out along it to the tip,
    # back along the right side and round the foot to the middle; then the mirror of all that, backwards.
    notch = max(i for i in range(n // 2) if left[i][0] <= C) + 1
    along = lambda i, j, k: [round(i + (j - i) * m / k) for m in range(k + 1)]
    out = through(left, along(notch, n, 12)) + round_end(left[-1], right[-1]) + through(right, along(n, 0, 14))
    out.append(round_end(right[0], left[0])[0])
    first, foot_end = (C, left[notch][1]), (C, out[-1][2][1])
    out[-1] = (out[-1][0], (out[-1][1][0], foot_end[1]), foot_end)
    flip = lambda p: (2 * C - p[0], p[1])
    ends = [first] + [c[2] for c in out]
    outline = out + [(flip(c[1]), flip(c[0]), flip(ends[i])) for i, c in reversed(list(enumerate(out)))]
    past = lambda a, b, by: (b[0] + (b[0] - a[0]) / math.dist(a, b) * by, b[1] + (b[1] - a[1]) / math.dist(a, b) * by)
    start, end = past(line[1], line[0], 45), past(line[-2], line[-1], 32)
    straight = lambda a, b: [(a, b, b)]
    middle = straight(start, line[0]) + through(line, along(0, n, 20)) + straight(line[-1], end)
    both = lambda curves: " ".join(path_of(start, curves, side, closed=False) for side in (1, -1))
    return path_of(first, outline), both(middle), both(middle[:20]), math.ceil(long[-1] + 45 + 32 + 2)


def horns_art(theme, mono=False):
    k = HORNS_IN_ICON
    return (f'<g transform="translate({C} {C + HORNS_DROP}) scale({k}) translate({-C} {-C})">'
            f'<path d="{horns_paths()[0]}" fill="#fff"/></g>')


def circle_art(theme, mono=False):
    """The magic circle, centred at (512, 512), its outer ring 350 across; for a theme with a motif, its drawing."""
    motif = theme.get("motif")
    if motif == "horns":
        return horns_art(theme, mono)
    if motif == "slime":
        return slime_art(theme, mono)
    if motif == "jelly":
        return jelly_art(theme, mono)
    if motif == "lotus":
        return lotus_art(theme, mono)
    if motif == "suspenders":
        return suspenders_art(theme, mono)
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
    if theme.get("down"):  # over the squircle's height on the Mac, near enough the whole square's elsewhere
        return f"""<filter id="drop" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity=".35"/></filter>
<linearGradient id="bg" gradientUnits="userSpaceOnUse" x1="0" y1="100" x2="0" y2="924"><stop offset="0" stop-color="{bg[0]}"/><stop offset=".5" stop-color="{bg[1]}"/><stop offset="1" stop-color="{bg[2]}"/></linearGradient>
<clipPath id="sq"><path d="{SQUIRCLE}"/></clipPath>"""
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
name = sys.argv[3] if len(sys.argv) > 3 else "horns"
if name == "list":
    print(" ".join(THEMES))
    sys.exit()
if name == "motifs":  # the themes drawn as something else than the circle (a tinted icon of their own)
    print(" ".join(k for k, v in THEMES.items() if v.get("motif")))
    sys.exit()
if kind == "-" and name == "horns":
    print(json.dumps({"full": horns_paths()[0], "small": horns_paths(1.12)[0], "line": horns_paths()[1], "body": horns_paths()[2], "length": horns_paths()[3]}))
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
    body = scaled(circle_art(theme), theme.get("android", 0.86))
else:
    sys.exit(f"unknown kind: {kind}")
open(out, "w").write(svg(body, theme))
