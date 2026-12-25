"""Rebuild desktop icon containers from the Web mark (CairoSVG and Pillow)."""

from io import BytesIO
from pathlib import Path

from cairosvg import svg2png
from PIL import Image


def render(mark):
    png = svg2png(bytestring=mark.read_bytes(), output_width=1024, output_height=1024)
    if not png:
        raise RuntimeError('No PNG output for the application icon')
    return Image.open(BytesIO(png)).convert('RGBA')


if __name__ == '__main__':
    folder = Path(__file__).resolve().parent
    mark = render(folder.parents[1] / 'frontend/public/workbench-mark.svg')
    mark.save(folder / 'FileTransitDesk.ico', sizes=[(n, n) for n in (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)])
    # Leave the normal macOS optical margin inside the 1024 px artboard.
    mac = Image.new('RGBA', mark.size)
    mac.paste(mark.resize((844, 844), Image.Resampling.LANCZOS), (90, 90))
    mac.save(folder / 'FileTransitDesk.icns')
