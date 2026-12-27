# Third-party notices

What sim95's own code borrows, and the data it can fetch. Packages from npm carry their own licences in `node_modules`.

## Truth Tracks

The sea-state spectrum, the Fourier wave tiles and the ship-wake model in `src/core/imaging/ocean.ts`, and the radar texture figures in `src/core/imaging/scene.ts`, are ported from [Truth Tracks](https://github.com/noiseinspacechannel/Truth-Tracks) and changed. Its licence:

```text
MIT License

Copyright (c) 2026 The Truth Tracks authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Umbra open data

The brightness of the radar's surfaces in `src/core/imaging/scene.ts` and `sar.ts` was set by comparison with images from the [Umbra Synthetic Aperture Radar (SAR) Open Data](https://registry.opendata.aws/umbra-open-data/) (© Umbra Lab, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). No image or part of one is in this repository.

## Map data

The imagery window's **Real map** scenes fetch these when one is rendered. Nothing is bundled.

- **Buildings, roads, water and land cover**: [OpenFreeMap](https://openfreemap.org) © [OpenMapTiles](https://www.openmaptiles.org/), data from [OpenStreetMap](https://www.openstreetmap.org/copyright) (Open Database License). OpenFreeMap requires this attribution; the window prints it under every image made this way.
- **Satellite photos** (live views on the graphics chip): [EOxCloudless](https://cloudless.eox.at) by [EOX IT Services GmbH](https://eox.at) (contains modified Copernicus Sentinel data 2016), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), from [EOX::Maps](https://maps.eox.at). Brightness and colour are changed. The view prints the credit, with links, while a photo shows.
- **Terrain** (also the hills of slanted satellite photos, when switched on): [Terrain Tiles](https://registry.opendata.aws/terrain-tiles/) (Mapzen, in the AWS open data programme), made from SRTM, 3DEP and GMTED2010 courtesy of the U.S. Geological Survey, ETOPO1 from NOAA, EU-DEM produced using Copernicus data, and regional sources listed in [the full attribution](https://github.com/tilezen/joerd/blob/master/docs/attribution.md).

If you publish an image of a real place, keep the attribution with it.
