"""Build Windows icon assets from the Mac app icon.

The macOS icon (assets/icon_512x512@2x.png, exported from Resources/Frame.icns)
sits inside Apple's icon grid with transparent padding and a drop shadow. Windows
icons fill more of their square, so crop to the opaque body first, then write:

  assets/frame.ico          multi-size app icon (exe, shortcuts, taskbar)
  assets/frame-256.png      window icon
  assets/tray*.png          notification-area icons (idle + recording)
"""
from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
MINT = (110, 232, 196, 255)
RED = (255, 69, 58, 255)


def app_icon() -> Image.Image:
    source = Image.open(ASSETS / "icon_512x512@2x.png").convert("RGBA")
    alpha = source.getchannel("A").point(lambda a: 255 if a > 200 else 0)
    box = alpha.getbbox()
    body = source.crop(box)
    side = max(body.size)
    # Leave a hair of margin so the rounded corners are not clipped by scaling.
    canvas = Image.new("RGBA", (int(side * 1.04), int(side * 1.04)), (0, 0, 0, 0))
    canvas.paste(body, ((canvas.width - body.width) // 2, (canvas.height - body.height) // 2), body)
    return canvas


def tray_icon(size: int, recording: bool) -> Image.Image:
    scale = 8
    big = size * scale
    image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    inset = big * 0.12
    length = big * 0.26
    width = max(scale * 2, int(big * 0.11))
    color = MINT
    left, top, right, bottom = inset, inset + big * 0.06, big - inset, big - inset - big * 0.06
    for (x, y, dx, dy) in [(left, top, 1, 1), (right, top, -1, 1), (left, bottom, 1, -1), (right, bottom, -1, -1)]:
        draw.line([(x, y + dy * length), (x, y), (x + dx * length, y)], fill=color, width=width, joint="curve")
        r = width / 2
        for px, py in [(x, y + dy * length), (x + dx * length, y), (x, y)]:
            draw.ellipse([px - r, py - r, px + r, py + r], fill=color)
    center = big / 2
    if recording:
        r = big * 0.2
        draw.ellipse([center - r, center - r, center + r, center + r], fill=RED)
    else:
        r = big * 0.08
        draw.ellipse([center - r, center - r, center + r, center + r], fill=color)
    return image.resize((size, size), Image.LANCZOS)


def main() -> None:
    icon = app_icon()
    sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
    icon.resize((256, 256), Image.LANCZOS).save(ASSETS / "frame-256.png")
    icon.resize((512, 512), Image.LANCZOS).save(ASSETS / "frame-512.png")
    icon.save(ASSETS / "frame.ico", sizes=[(s, s) for s in sizes])
    for old in list(ASSETS.glob("tray*.png")):
        old.unlink()
    tray_sizes = [(s, s) for s in (16, 20, 24, 32, 40, 48, 64)]
    tray_icon(64, False).save(ASSETS / "tray.ico", sizes=tray_sizes)
    tray_icon(64, True).save(ASSETS / "tray-recording.ico", sizes=tray_sizes)
    print("wrote", sorted(p.name for p in ASSETS.glob("frame*")), "and tray icons")


if __name__ == "__main__":
    main()
