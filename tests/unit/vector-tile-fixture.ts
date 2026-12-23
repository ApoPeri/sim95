/** Encodes a small Mapbox vector tile, for tests. */
export interface FixtureFeature { readonly layer: string; readonly type: 2 | 3; readonly tags: Readonly<Record<string, string | number>>; /** Paths in tile units; polygon rings are not closed. */ readonly paths: readonly (readonly (readonly [number, number])[])[] }

const varint = (value: number): number[] => { const out: number[] = []; do { const low = value % 128; value = Math.floor(value / 128); out.push(value > 0 ? low | 128 : low); } while (value > 0); return out; };
const field = (id: number, body: readonly number[]): number[] => [...varint(id << 3 | 2), ...varint(body.length), ...body];
const text = (value: string): number[] => [...new TextEncoder().encode(value)];
const zigzag = (value: number): number => value < 0 ? -2 * value - 1 : 2 * value;

export function encodeVectorTile(features: readonly FixtureFeature[], extent = 4096): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  for (const name of new Set(features.map(feature => feature.layer))) {
    const keys: string[] = [], values: (string | number)[] = [], body: number[] = [...field(1, text(name))];
    const place = <T>(list: T[], item: T): number => { if (!list.includes(item)) list.push(item); return list.indexOf(item); };
    for (const feature of features.filter(item => item.layer === name)) {
      const tags = Object.entries(feature.tags).flatMap(([key, value]) => [...varint(place(keys, key)), ...varint(place(values, value))]);
      const geometry: number[] = [];
      let x = 0, y = 0;
      for (const path of feature.paths) {
        path.forEach(([px, py], at) => {
          if (at === 0) geometry.push(...varint(1 << 3 | 1)); else if (at === 1) geometry.push(...varint((path.length - 1) << 3 | 2));
          geometry.push(...varint(zigzag(px - x)), ...varint(zigzag(py - y)));
          x = px; y = py;
        });
        if (feature.type === 3) geometry.push(...varint(1 << 3 | 7));
      }
      body.push(...field(2, [...field(2, tags), ...varint(3 << 3), feature.type, ...field(4, geometry)]));
    }
    for (const key of keys) body.push(...field(3, text(key)));
    for (const value of values) body.push(...field(4, typeof value === "string" ? field(1, text(value)) : [...varint(5 << 3), ...varint(value)]));
    body.push(...varint(5 << 3), ...varint(extent));
    out.push(...field(3, body));
  }
  return Uint8Array.from(out);
}
