# Texture credits

`earth-day.jpg` is the cloudless 8K (8192 x 4096) **Natural Earth III** colour texture
(`2_no_clouds_8k.jpg`) by **Tom Patterson**, www.shadedrelief.com
(<https://www.shadedrelief.com/natural3/pages/textures.html>), MD5
`59704167f3327f80ed02a1c235f2f785`. Natural Earth III is in the public domain and may be used
freely; a credit is requested and given here. Clouds are deliberately absent from the
basemap: they live in `earth-clouds.jpg` and are drawn as a separate, toggleable layer.

`earth-night.jpg`, `earth-clouds.jpg` and `earth-normal.jpg` are the
Earth maps from **Solar System Scope** (<https://www.solarsystemscope.com/textures/>), by
INOVE, Bratislava, Slovakia; the night and cloud maps are 8K (8192 x 4096) and the normal map
is resized to 4096 x 2048 from the 8K original. It only modulates shading, so the half
resolution is invisible on screen and saves about 100 MB of texture memory.

The Solar System Scope maps are licensed under [Attribution 4.0 International (CC BY 4.0)](https://creativecommons.org/licenses/by/4.0/):
you may use, adapt and share them, including commercially, provided the credit above is kept.

The normal map is published as TIFF, which browsers cannot decode; it is stored here as a
high-quality JPEG conversion (`sips -s format jpeg`), resized to 4K. The night
and cloud maps are the published JPEGs, unmodified, as is the Natural Earth III day map.

The app loads WebP copies of these four Earth maps, which are about a third of the size. The JPEGs
are the masters: the WebP files are encoded from them, and `tools/cinematic` reads them directly.
They live in `tools/cinematic/textures/`, so that builds do not carry them.
All are made with `cwebp -m 6 -sharp_yuv -metadata icc -q <quality>`: 78 for the day and night maps,
75 for the clouds and 90 for the normal map.

Smaller copies load at startup, because sending an 8K map to the GPU blocks the page for about
200 ms: `earth-day-4k.webp` and `earth-night-4k.webp` (4096 x 2048), `earth-normal-2k.webp`
(2048 x 1024), `moon-color-2k.jpg` (2048 x 1024) and `moon-normal-1k.jpg` (1024 x 512). The Earth
ones are encoded from the JPEG masters as above, with `-resize <width> <height>`. The Moon ones are
the full maps resized with `sips -Z <width> -s format jpeg -s formatOptions 88` (90 for the normal
map). The full maps replace them when the camera comes close.

`earthy.png` is unrelated original artwork for the tutorial toolbar button.

## Moon

`moon-color.jpg` and `moon-normal.jpg` come from the **CGI Moon Kit** by **NASA's Scientific
Visualization Studio** (<https://svs.gsfc.nasa.gov/4720>), built from Lunar Reconnaissance Orbiter
data: the LROC WAC colour mosaic (Arizona State University) and LOLA gridded elevation (PDS
Geosciences Node). NASA imagery is not copyrighted; the credit is requested and given here.

- `moon-color.jpg` — `lroc_color_poles_8k.tif` (8192 x 4096, 24-bit TIFF), converted to JPEG
  quality 90 with `sips -s format jpeg -s formatOptions 90`. It matches the 8K Earth day map.
- `moon-normal.jpg` — a tangent-space normal map (R east, G north, B up), 4096 x 2048 to match
  the Earth normal map. It is computed from `ldem_16_uint.tif` (5760 x 2880, 16-bit
  half-metres) with `node tools/generate/make-moon-normal-map.mjs ldem_16_uint.tif`, then
  `sips -s format jpeg -s formatOptions 92`.

Both maps are equirectangular, north up, with longitude 0° (the sub-Earth point) at the centre.
