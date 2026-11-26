// Custom fields: any key starting with "x-" on the scenario, a constellation, satellite, sensor,
// ground site or mover is the author's own data. The simulator keeps it through open, edit and
// save without reading it, so a scenario can carry whatever its mission needs (requirements,
// costs, provenance, labels for an embedding page) without a schema change.

/** `{ "x-anything": <any JSON value> }` */
export type ExtensionFields = { readonly [key: `x-${string}`]: unknown };

export const MAX_EXTENSION_JSON_LENGTH = 1_000_000;

const isExtensionKey = (key: string): key is `x-${string}` => key.startsWith("x-") && key.length > 2;

export function validateExtensionFields(source: object, where: string): void {
  let length = 0;
  for (const [key, value] of Object.entries(source)) {
    if (!isExtensionKey(key)) continue;
    let text: string | undefined;
    try { text = JSON.stringify(value); } catch { /* reported below */ }
    if (text === undefined) throw new RangeError(`${where} ${key} must be a JSON value`);
    length += text.length;
  }
  if (length > MAX_EXTENSION_JSON_LENGTH) throw new RangeError(`${where}: x- fields exceed ${MAX_EXTENSION_JSON_LENGTH} characters`);
}

/** A copy of the object's x- fields. */
export function extensionFields(source: object): ExtensionFields {
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) if (isExtensionKey(key)) fields[key] = JSON.parse(JSON.stringify(value)) as unknown;
  return fields as ExtensionFields;
}
