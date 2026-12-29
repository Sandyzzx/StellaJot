#!/usr/bin/env python3
"""Generate the StellaJot application icon set (WP-06).

Design: a rounded-rectangle note tile (corner radius ~22% of the tile, tile
occupies ~88% of the canvas for restrained breathing room) filled with the
signature indigo-violet gradient (#726AF8 top-left -> #5049C8 bottom-right),
a faint inner highlight stroke, and the warm-white (#FFFEFA) four-point AI
star + companion star in the exact geometry of the QuickBar AI mark.

All artwork is rendered at 4x supersampling (2048px master, stars sampled from
the SVG cubic/quadratic paths at high resolution) and reduced with Lanczos so
every exported size stays crisp and alias-free.

Outputs (src-tauri/icons/):
  32x32.png, 64x64.png, 128x128.png, 128x128@2x.png, icon.png (512x512),
  icon.ico (16/24/32/48/64/128/256), icon.icns (multi-resolution PNG chunks),
  Square*Logo.png, StoreLogo.png, source.png (1024px reference).
"""

from __future__ import annotations

import io
import os
import struct
import sys

from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ICONS_DIR = os.path.join(ROOT, "src-tauri", "icons")

MASTER = 2048
GRADIENT_TOP_LEFT = (0x72, 0x6A, 0xF8)
GRADIENT_BOTTOM_RIGHT = (0x50, 0x49, 0xC8)
STAR_COLOR = (0xFF, 0xFE, 0xFA, 255)
TILE_FRACTION = 0.88
CORNER_FRACTION = 0.22  # corner radius as a fraction of the tile side


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def make_gradient(size: int) -> Image.Image:
    """Diagonal top-left -> bottom-right linear gradient rendered small then upscaled."""
    n = 512
    img = Image.new("RGB", (n, n))
    pixels = []
    denom = 2.0 * (n - 1)
    for y in range(n):
        for x in range(n):
            t = (x + y) / denom
            pixels.append(
                (
                    round(lerp(GRADIENT_TOP_LEFT[0], GRADIENT_BOTTOM_RIGHT[0], t)),
                    round(lerp(GRADIENT_TOP_LEFT[1], GRADIENT_BOTTOM_RIGHT[1], t)),
                    round(lerp(GRADIENT_TOP_LEFT[2], GRADIENT_BOTTOM_RIGHT[2], t)),
                )
            )
    img.putdata(pixels)
    return img.resize((size, size), Image.Resampling.BICUBIC)


def cubic(p0, p1, p2, p3, steps=48):
    points = []
    for i in range(1, steps + 1):
        t = i / steps
        mt = 1.0 - t
        x = (
            mt * mt * mt * p0[0]
            + 3 * mt * mt * t * p1[0]
            + 3 * mt * t * t * p2[0]
            + t * t * t * p3[0]
        )
        y = (
            mt * mt * mt * p0[1]
            + 3 * mt * mt * t * p1[1]
            + 3 * mt * t * t * p2[1]
            + t * t * t * p3[1]
        )
        points.append((x, y))
    return points


def quad(p0, p1, p2, steps=32):
    points = []
    for i in range(1, steps + 1):
        t = i / steps
        mt = 1.0 - t
        x = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0]
        y = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1]
        points.append((x, y))
    return points


def star_polygons():
    """Exact path geometry of QuickBar StarIcon (viewBox 0 0 24 24).

    Main star:  M10.4 2.2 C11.65 9.15 12.9 10.65 19.6 12.2 C12.9 13.75 11.65 15.2 10.4 22.2
                C9.15 15.2 7.9 13.75 1.2 12.2 C7.9 10.65 9.15 9.15 10.4 2.2 Z
    Companion:  M19 1.2 Q19.6 4.6 22.7 5.1 Q19.6 5.6 19 9 Q18.4 5.6 15.3 5.1 Q18.4 4.6 19 1.2 Z
    """
    main = [(10.4, 2.2)]
    main += cubic((10.4, 2.2), (11.65, 9.15), (12.9, 10.65), (19.6, 12.2))
    main += cubic((19.6, 12.2), (12.9, 13.75), (11.65, 15.2), (10.4, 22.2))
    main += cubic((10.4, 22.2), (9.15, 15.2), (7.9, 13.75), (1.2, 12.2))
    main += cubic((1.2, 12.2), (7.9, 10.65), (9.15, 9.15), (10.4, 2.2))
    main.append((10.4, 2.2))

    companion = [(19.0, 1.2)]
    companion += quad((19.0, 1.2), (19.6, 4.6), (22.7, 5.1))
    companion += quad((22.7, 5.1), (19.6, 5.6), (19.0, 9.0))
    companion += quad((19.0, 9.0), (18.4, 5.6), (15.3, 5.1))
    companion += quad((15.3, 5.1), (18.4, 4.6), (19.0, 1.2))
    companion.append((19.0, 1.2))
    return [main, companion]


def render_master(size: int = MASTER) -> Image.Image:
    s = float(size)
    tile_side = s * TILE_FRACTION
    margin = (s - tile_side) / 2.0
    radius = tile_side * CORNER_FRACTION
    box = (round(margin), round(margin), round(margin + tile_side), round(margin + tile_side))

    # 1) Rounded-rect mask + diagonal gradient fill.
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(box, radius=radius, fill=255)
    gradient = make_gradient(size)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.paste(gradient, (0, 0), mask)

    # 2) Faint inner highlight stroke following the rounded tile.
    inset = tile_side * 0.018
    highlight = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    stroke_w = max(2, round(tile_side * 0.008))
    ImageDraw.Draw(highlight).rounded_rectangle(
        (
            round(margin + inset),
            round(margin + inset),
            round(margin + tile_side - inset),
            round(margin + tile_side - inset),
        ),
        radius=max(1.0, radius - inset),
        outline=(255, 255, 255, 46),
        width=stroke_w,
    )
    canvas = Image.alpha_composite(canvas, highlight)

    # 3) Warm-white four-point main star + top-right companion star.
    #    Match the QuickBar mark proportions: viewBox 24, artwork centred.
    art_side = tile_side * 0.70
    scale = art_side / 24.0
    offset_x = margin + (tile_side - art_side) / 2.0 - 0.35 * scale
    offset_y = margin + (tile_side - art_side) / 2.0 + 0.15 * scale
    stars = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(stars)
    for polygon in star_polygons():
        pts = [(offset_x + x * scale, offset_y + y * scale) for x, y in polygon]
        draw.polygon(pts, fill=STAR_COLOR)
    canvas = Image.alpha_composite(canvas, stars)
    return canvas


def resized(master: Image.Image, size: int) -> Image.Image:
    return master.resize((size, size), Image.Resampling.LANCZOS)


def write_png(master: Image.Image, path: str, size: int) -> None:
    img = master if master.size == (size, size) else resized(master, size)
    img.save(path, format="PNG", optimize=True)


def write_wide_png(master: Image.Image, path: str, width: int = 310, height: int = 150) -> None:
    """Center the supersampled icon on a transparent wide MSIX tile canvas."""
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    icon_size = min(width, height) - 18
    tile = resized(master, icon_size)
    offset = ((width - icon_size) // 2, (height - icon_size) // 2)
    canvas.alpha_composite(tile, offset)
    canvas.save(path, format="PNG", optimize=True)


def write_ico(master: Image.Image, path: str) -> None:
    sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    # Build each frame ourselves from the supersampled master so every ICO
    # resolution is a direct Lanczos reduction rather than a chained resize.
    frames = [resized(master, w) for w, _ in sizes]
    largest = frames[-1]
    largest.save(
        path,
        format="ICO",
        sizes=sizes,
        append_images=frames[:-1],
    )


def write_icns(master: Image.Image, path: str) -> None:
    """Write a modern PNG-based ICNS container (ic07..ic14 + icp4/icp5/icp6)."""
    chunks = [
        (b"icp4", 16),
        (b"icp5", 32),
        (b"icp6", 64),
        (b"ic07", 128),
        (b"ic08", 256),
        (b"ic09", 512),
        (b"ic10", 1024),
        (b"ic11", 32),
        (b"ic12", 64),
        (b"ic13", 256),
        (b"ic14", 512),
    ]
    payload = bytearray()
    for code, size in chunks:
        img = resized(master, size)
        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True)
        data = buf.getvalue()
        payload += code + struct.pack(">I", len(data) + 8) + data
    total = 8 + len(payload)
    with open(path, "wb") as handle:
        handle.write(b"icns" + struct.pack(">I", total))
        handle.write(payload)


def main() -> int:
    os.makedirs(ICONS_DIR, exist_ok=True)
    # 保护现有品牌主图标（深靛底奶黄便签星标）：默认仅从现有 src-tauri/icons/icon.png 派生
    # MSIX 所需宽磁贴 Wide310x150Logo.png；仅显式传 --regenerate-legacy 时才重绘旧版程序图标。
    if "--regenerate-legacy" not in sys.argv:
        brand_png = os.path.join(ICONS_DIR, "icon.png")
        if not os.path.isfile(brand_png):
            raise FileNotFoundError(f"Missing brand icon: {brand_png}")
        with Image.open(brand_png) as img:
            brand = img.convert("RGBA")
            write_wide_png(brand, os.path.join(ICONS_DIR, "Wide310x150Logo.png"), 310, 150)
        print(f"[icons] Derived Wide310x150Logo.png from brand icon -> {ICONS_DIR}")
        return 0

    master = render_master(MASTER)

    outputs = {
        "32x32.png": 32,
        "64x64.png": 64,
        "128x128.png": 128,
        "128x128@2x.png": 256,
        "icon.png": 512,
        "source.png": 1024,
        "StoreLogo.png": 50,
        "Square30x30Logo.png": 30,
        "Square44x44Logo.png": 44,
        "Square71x71Logo.png": 71,
        "Square89x89Logo.png": 89,
        "Square107x107Logo.png": 107,
        "Square142x142Logo.png": 142,
        "Square150x150Logo.png": 150,
        "Square284x284Logo.png": 284,
        "Square310x310Logo.png": 310,
    }
    for name, size in outputs.items():
        write_png(master, os.path.join(ICONS_DIR, name), size)
    write_wide_png(master, os.path.join(ICONS_DIR, "Wide310x150Logo.png"), 310, 150)
    write_ico(master, os.path.join(ICONS_DIR, "icon.ico"))
    write_icns(master, os.path.join(ICONS_DIR, "icon.icns"))

    # Self-check: report generated dimensions.
    for name in ("32x32.png", "128x128.png", "128x128@2x.png", "icon.png", "icon.ico", "icon.icns"):
        full = os.path.join(ICONS_DIR, name)
        with Image.open(full) as img:
            print(f"[icons] {name}: {img.size[0]}x{img.size[1]} {os.path.getsize(full)} bytes")
    with Image.open(os.path.join(ICONS_DIR, "icon.ico")) as ico:
        print(f"[icons] icon.ico sizes: {sorted(ico.ico.sizes())}")
    with Image.open(os.path.join(ICONS_DIR, "icon.icns")) as icns:
        print(f"[icons] icon.icns entries: {len(icns.info.get('sizes', []))}")
    print(f"[icons] OK -> {ICONS_DIR}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
