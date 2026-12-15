#!/usr/bin/env python3
"""
Generate all S-Server app icons.

Run from the project root:
    python generate_icons.py

Requires Pillow (pip install Pillow).

Writes 6 files into ./assets/:
    icon.png                    1024x1024  full-bleed, iOS / legacy Android
    android-icon-foreground.png 1024x1024  adaptive foreground (safe zone)
    android-icon-background.png 1024x1024  adaptive background (dark + glow)
    android-icon-monochrome.png 1024x1024  white silhouette (themed icons)
    splash-icon.png             1024x1024  transparent bg, design centered
    favicon.png                 48x48      for web
"""

import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFilter
except ImportError:
    print("ERROR: Pillow not installed. Run:")
    print("    python -m pip install Pillow")
    sys.exit(1)

# ---------------------------------------------------------------------------
# Brand colors — matched to S-Server's web UI (LISTING_CSS)
# ---------------------------------------------------------------------------

BG_DARK = (22, 24, 28)           # #16181c  page background
BG_GLOW = (40, 48, 64)           # subtle radial highlight
ACCENT = (138, 180, 232, 255)    # #8ab4e8  folder / signal color
WHITE = (255, 255, 255, 255)     # monochrome silhouettes

OUT = Path(__file__).parent / "assets"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def make_background(size: int, with_glow: bool = True) -> Image.Image:
    """Dark background with a subtle radial glow behind the design."""
    img = Image.new("RGBA", (size, size), (*BG_DARK, 255))
    if not with_glow:
        return img
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    margin = size * 0.15
    gd.ellipse([margin, margin, size - margin, size - margin],
               fill=(*BG_GLOW, 180))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=size * 0.1))
    return Image.alpha_composite(img, glow)


def draw_folder_signal(draw: ImageDraw.ImageDraw, cx: float, cy: float,
                       m: float, color: tuple, arc_max: float = 180) -> None:
    """
    Draw the folder + signal motif centered at (cx, cy), scaled by m.

    The folder body is 380w x 200h (in design units at m=1).
    Three signal arcs radiate up-right from the body's top-right corner.
    """
    # Folder body — rounded rect, top-left corner of body at (-290, 0) from center
    draw.rounded_rectangle(
        (cx - 290 * m, cy, cx + 90 * m, cy + 200 * m),
        radius=25 * m,
        fill=color,
    )

    # Folder tab — small flap top-left, overlapping the body's top edge
    draw.rounded_rectangle(
        (cx - 290 * m, cy - 90 * m, cx - 110 * m, cy + 20 * m),
        radius=15 * m,
        fill=color,
    )

    # Signal arcs from body's top-right corner
    sig_x = cx + 90 * m
    sig_y = cy
    line_w = max(int(20 * m), 4)

    for pct in (0.39, 0.69, 1.0):
        radius = arc_max * pct * m
        bbox = (sig_x - radius, sig_y - radius, sig_x + radius, sig_y + radius)
        draw.arc(bbox, start=-90, end=0, fill=color, width=line_w)

    # Small dot at origin — anchors the arcs
    dr = 12 * m
    draw.ellipse((sig_x - dr, sig_y - dr, sig_x + dr, sig_y + dr), fill=color)


# ---------------------------------------------------------------------------
# Icon generators
# ---------------------------------------------------------------------------

def make_main_icon(size: int = 1024) -> Image.Image:
    """Full-bleed: gradient bg + folder + signal, scaled up for iOS."""
    img = make_background(size)
    draw = ImageDraw.Draw(img)
    s = size / 1024.0
    draw_folder_signal(draw, size / 2, size / 2, m=s * 1.3, color=ACCENT)
    return img


def make_adaptive_foreground(size: int = 1024) -> Image.Image:
    """Adaptive icon foreground — transparent bg, content fits safe zone."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    s = size / 1024.0
    draw_folder_signal(draw, size / 2, size / 2, m=s * 1.0, color=ACCENT, arc_max=180)
    return img


def make_adaptive_background(size: int = 1024) -> Image.Image:
    """Adaptive icon background — glow only."""
    return make_background(size, with_glow=True)


def make_adaptive_monochrome(size: int = 1024) -> Image.Image:
    """White silhouette for Android 13+ themed icons."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    s = size / 1024.0
    draw_folder_signal(draw, size / 2, size / 2, m=s * 1.0, color=WHITE, arc_max=180)
    return img


def make_splash(size: int = 1024) -> Image.Image:
    """Splash — transparent bg, design with comfortable margin."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)
    s = size / 1024.0
    draw_folder_signal(draw, size / 2, size / 2, m=s * 0.7, color=ACCENT)
    return img


def make_favicon() -> Image.Image:
    """48x48 favicon — main icon downsampled."""
    return make_main_icon(1024).resize((48, 48), Image.LANCZOS)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def main():
    OUT.mkdir(exist_ok=True)

    icons = [
        ("icon.png",                    make_main_icon(1024)),
        ("android-icon-foreground.png", make_adaptive_foreground(1024)),
        ("android-icon-background.png", make_adaptive_background(1024)),
        ("android-icon-monochrome.png", make_adaptive_monochrome(1024)),
        ("splash-icon.png",             make_splash(1024)),
        ("favicon.png",                 make_favicon()),
    ]

    for name, img in icons:
        path = OUT / name
        img.save(path)
        print(f"  wrote  {path.name:32s}  {img.size[0]}x{img.size[1]}")

    print()
    print("Done. Preview the icons:")
    print(f"    start {OUT / 'icon.png'}")
    print()
    print("If the design needs tweaks, edit generate_icons.py and rerun.")


if __name__ == "__main__":
    main()