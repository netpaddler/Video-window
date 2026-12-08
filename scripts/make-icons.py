#!/usr/bin/env python3
"""Draw the Video Window toolbar icons."""

from pathlib import Path

from PIL import Image, ImageDraw


def draw(size: int) -> Image.Image:
    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    pen = ImageDraw.Draw(image)
    radius = max(2, size // 6)
    pen.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=(14, 14, 16, 255))

    margin = max(2, round(size * 0.16))
    stroke = max(1, round(size * 0.07))
    pen.rounded_rectangle(
        (margin, margin, size - 1 - margin, size - 1 - margin),
        radius=max(1, size // 10),
        outline=(244, 244, 245, 255),
        width=stroke,
    )

    # Play triangle, optically centered.
    scale = size * 0.18
    cx = size * 0.54
    cy = size * 0.52
    triangle = [
        (cx - scale * 0.85, cy - scale),
        (cx - scale * 0.85, cy + scale),
        (cx + scale * 1.05, cy),
    ]
    pen.polygon(triangle, fill=(255, 90, 54, 255))
    return image


def main() -> None:
    out = Path(__file__).resolve().parents[1] / "extension" / "icons"
    out.mkdir(parents=True, exist_ok=True)
    for size in (16, 32, 48, 128):
        draw(size).save(out / f"icon{size}.png")
    print(f"wrote icons in {out}")


if __name__ == "__main__":
    main()
