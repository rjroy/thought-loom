# Thoughtloom icon

[Editable SVG](thoughtloom.svg) · [Original PNG](source.png) · [Size and background preview](preview.png)

**Approved:** rounded version, 276-unit corner radius. [Waystation](../../.waystation/icon.svg) and the [Next.js browser icon](../../apps/web/src/app/icon.svg) use identical copies of the editable SVG. Next.js also serves a [16/32/48 px favicon](../../apps/web/src/app/favicon.ico) and a [180 px Apple touch icon](../../apps/web/src/app/apple-icon.png).

To reproduce the raster exports from the repository root with librsvg 2.63.4 and ImageMagick 7.1.2-36:

```sh
app=apps/web/src/app
rsvg-convert -w 180 -h 180 -o "$app/apple-icon.png" design/icon-candidate/thoughtloom.svg
magick "$app/apple-icon.png" -define icon:auto-resize=48,32,16 "$app/favicon.ico"
```

Two ribbons cross without breaking the cream strand, a small reference to [Thoughtloom](../../README.md) preserving an original thought as other ideas connect to it. The mark uses the [Quiet Night palette](../../apps/web/DESIGN.md): cream `#FEF6E1` and lantern gold `#EFB83F` on solid night teal `#031315`. The rounded square has transparent outer corners. The SVG contains no lettering.

## Source and trace

- Generated on 2026-12-14 UTC in one native OpenAI ImageGen call through Codex CLI 0.174.0 using verified ChatGPT subscription login. The image model was not reported. Codex logged `turn_ended` startup errors for its `node_repl` and `cua_repl` helpers after returning a working image; no rerender was needed.
- Native file: `$HOME/.codex/generated_images/01a27246-40cb-76d2-9699-0993ba152455/exec-779abaff-8fb7-46d8-9fa4-e4274d56b84e.png`. `source.png` is a byte-identical copy. It decodes as a 1254 × 1254, 8-bit sRGB PNG with no alpha. The source has slight tonal variation; the trace deliberately reduces it to three flat sRGB colors.
- ImageMagick 7.1.2-36 Q16-HDRI separated the two strand masks. Potrace 1.16 traced their contours; no ribbon paths were drawn by hand. The gold path extends under the cream at the crossing to avoid a dark antialias seam. The SVG has a `0 0 1254 1254` viewBox, one background rectangle, and two editable fill paths.
- At the user's request, only the SVG background changed from square to `rx="276"`, about 22% of the width. The original PNG, traced paths, fills and framing are unchanged. No new image was generated.

To reproduce the SVG on stdout without modifying the master, run this block from this directory with Bash, Python 3.14.10 and the versions above:

```bash
(
set -euo pipefail
scratch=$(mktemp -d /tmp/opencode/thoughtloom-icon-trace.XXXXXXXX)
trap 'rm -f -- "$scratch"/{cream.png,gold.png,cream.pbm,gold.pbm,cream.svg,gold.svg}; rmdir -- "$scratch"' EXIT
magick source.png -colorspace sRGB -fx 'r>.49 && b>.64*r ? 1 : 0' -colorspace gray "$scratch/cream.png"
magick source.png -colorspace sRGB -fx 'r>.47 && b<=.64*r ? 1 : 0' -colorspace gray "$scratch/gold.png"
magick "$scratch/cream.png" -negate PBM:"$scratch/cream.pbm"
magick \( "$scratch/gold.png" -morphology Dilate Disk:6 \) "$scratch/cream.png" \
  -compose Multiply -composite "$scratch/gold.png" -compose Lighten -composite -negate PBM:"$scratch/gold.pbm"
for color in cream gold; do
  potrace --svg --flat --turdsize 24 --opttolerance .9 -o "$scratch/$color.svg" "$scratch/$color.pbm"
done
python3 - "$scratch" <<'PY'
import sys
from pathlib import Path
from xml.etree import ElementTree as ET

print('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1254 1254">')
print('  <rect width="1254" height="1254" rx="276" fill="#031315"/>')
print('  <g transform="translate(0 1254) scale(.1 -.1)">')
for name, fill in [('gold', '#efb83f'), ('cream', '#fef6e1')]:
    root = ET.parse(Path(sys.argv[1]) / f'{name}.svg')
    data = ' '.join(root.find('.//{http://www.w3.org/2000/svg}path').attrib['d'].split())
    print(f'    <path fill="{fill}" d="{data}"/>')
print('  </g>\n</svg>')
PY
)
```

This reproduces the conversion from the packaged PNG, not the original generation.

## Inspection

- The native and durable copy hashes matched. The recipe reproduced the SVG byte for byte. The SVG parsed as XML with only the expected root, rectangle, group and two paths. No bitmap, fonts, external references, scripts or event handlers.
- `rsvg-convert -w "$size" -h "$size" -o render.png thoughtloom.svg` rendered at 16, 24, 32, 64, 128 and 1254 px using librsvg 2.63.4. `magick identify -format '%wx%h' render.png` confirmed dimensions. Sampling the decoded bytes from `magick render.png -alpha extract -depth 8 gray:-` found all four corner pixels fully transparent, the center and all four edge midpoints fully opaque, and intermediate alpha on the rounded edges at every size.
- The preview shows the actual-size 16, 24, 32, 64 and 128 px renders over dark `#344548` and light `#FEF6E1` surrounds. The corners round cleanly without a matte halo. At 16 px the two-color crossed silhouette stays distinct, though the over-under detail is easier to see at 24 px and above. The preview is inspection evidence, not a runtime derivative.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `thoughtloom.svg` | 1,208 | `8e50bd11a8ac74e7ba92ba763f25fc4a30d9defece07d7d064764cc5acfa746a` |
| `source.png` | 1,216,748 | `df1ab854b7af6daed16648c65d7159ed2177221f533f1eaa01c907eedb522ca8` |
| `preview.png` | 48,860 | `9ab3bbe2c63d46407700c53a9b1f47d3fb3c186bb07743501b9ff60eb93c5b17` |
