# Turns the PNGs from tools/landing-shots.js into the WebP images the home page uses.
# Run: python3 tools/landing-shots.py <dir with the PNGs>
import sys, os
from PIL import Image
src = sys.argv[1]; out = os.path.join(os.path.dirname(__file__), "..", "public", "img")
def save(name, im, width):
    if im.width > width: im = im.resize((width, round(im.height * width / im.width)), Image.LANCZOS)
    im.save(os.path.join(out, name), "WEBP", quality=86, method=6)
d = Image.open(os.path.join(src, "today-desktop.png")).convert("RGB"); save("app-today-desktop.webp", d, 1400)
p = Image.open(os.path.join(src, "today-phone.png")).convert("RGB"); save("app-today-phone.webp", p.crop((0, 0, p.width, round(p.width * 2.05))), 600)
l = Image.open(os.path.join(src, "logs.png")).convert("RGB"); save("app-logs.webp", l, 1100)
e = Image.open(os.path.join(src, "equipment.png")).convert("RGB"); save("app-equipment.webp", e.crop((0, 0, e.width, round(e.height * 0.57))), 1100)

# new version tags on the home page, so browsers don't keep showing yesterday's pictures
import re, hashlib
page = os.path.join(os.path.dirname(__file__), "..", "public", "landing.html")
html = open(page).read()
html = re.sub(r'src="/img/([a-z0-9-]+\.webp)(?:\?v=[0-9a-f]+)?"', lambda m: 'src="/img/%s?v=%s"' % (m.group(1), hashlib.sha1(open(os.path.join(out, m.group(1)), "rb").read()).hexdigest()[:8]), html)
open(page, "w").write(html)
