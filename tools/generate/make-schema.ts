// Writes schema/scenario.schema.json: a JSON Schema for scenario files, generated from the
// `Mission` type in src/core/types.ts so it cannot drift from the code. Doc comments on the
// types become descriptions, which editors show while a scenario is being written.
//
//   node tools/generate/make-schema.ts            write the schema
//   node tools/generate/make-schema.ts --check    fail if the written schema is out of date
//
// The schema checks shape (fields, types, allowed words); the simulator's own validation
// (`sim95 validate`, src/cli/validate.ts) checks everything else: ranges, references, physics.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = `${root}schema/scenario.schema.json`;
const program = ts.createProgram([`${root}src/core/types.ts`], {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true, exactOptionalPropertyTypes: true, allowImportingTsExtensions: true, noEmit: true,
});
const checker = program.getTypeChecker();
const source = program.getSourceFile(`${root}src/core/types.ts`)!;
const missionSymbol = checker.getExportsOfModule(checker.getSymbolAtLocation(source)!).find(symbol => symbol.name === "Mission")!;
const missionType = checker.getDeclaredTypeOfSymbol(missionSymbol);

type Schema = Record<string, unknown>;
const defs: Record<string, Schema> = {};
const inProgress = new Set<string>();

function describe(symbol: ts.Symbol | undefined): string | undefined {
  if (!symbol) return undefined;
  const text = ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
  return text || undefined;
}

/** A name for a reusable definition: interfaces and aliases declared in our own source. */
function definitionName(type: ts.Type): string | undefined {
  const symbol = type.aliasSymbol ?? type.getSymbol();
  if (!symbol || symbol.name.startsWith("__") || (type.aliasTypeArguments?.length ?? 0) > 0) return undefined;
  if ((type as ts.TypeReference).typeArguments?.length) return undefined;
  const declaration = symbol.declarations?.[0];
  if (!declaration || !declaration.getSourceFile().fileName.startsWith(`${root}src/`)) return undefined;
  if (!(ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration))) return undefined;
  if (type.flags & ts.TypeFlags.StringLiteral || type.flags & ts.TypeFlags.NumberLiteral) return undefined;
  return symbol.name;
}

function convert(type: ts.Type): Schema {
  const name = definitionName(type);
  if (name) {
    if (!defs[name] && !inProgress.has(name)) {
      inProgress.add(name);
      const schema = convertInline(type);
      const description = describe(type.aliasSymbol ?? type.getSymbol());
      defs[name] = description && !schema.description ? { description, ...schema } : schema;
      inProgress.delete(name);
    }
    return { $ref: `#/$defs/${name}` };
  }
  return convertInline(type);
}

function convertInline(type: ts.Type): Schema {
  if (type.flags & ts.TypeFlags.Unknown || type.flags & ts.TypeFlags.Any) return {};
  if (type.flags & ts.TypeFlags.String) return { type: "string" };
  if (type.flags & ts.TypeFlags.Number) return { type: "number" };
  if (type.flags & ts.TypeFlags.Boolean) return { type: "boolean" };
  if (type.flags & ts.TypeFlags.Null) return { type: "null" };
  if (type.isStringLiteral()) return { const: type.value };
  if (type.isNumberLiteral()) return { const: type.value };
  if (type.flags & ts.TypeFlags.BooleanLiteral) return { const: (type as unknown as { intrinsicName: string }).intrinsicName === "true" };
  if (type.flags & ts.TypeFlags.TemplateLiteral) return { type: "string" };
  if (type.isUnion()) {
    const members = type.types.filter(member => !(member.flags & ts.TypeFlags.Undefined));
    // true | false arrives as a union of the two literals.
    if (members.length === 2 && members.every(member => member.flags & ts.TypeFlags.BooleanLiteral)) return { type: "boolean" };
    if (members.every(member => member.isStringLiteral())) return { enum: members.map(member => (member as ts.StringLiteralType).value) };
    if (members.length === 1) return convert(members[0]!);
    return { anyOf: members.map(convert) };
  }
  if (checker.isTupleType(type)) {
    const items = checker.getTypeArguments(type as ts.TypeReference);
    return { type: "array", prefixItems: items.map(convert), minItems: items.length, maxItems: items.length };
  }
  if (checker.isArrayType(type) || checker.isArrayLikeType(type) && (type as ts.TypeReference).typeArguments?.length === 1) {
    return { type: "array", items: convert(checker.getTypeArguments(type as ts.TypeReference)[0]!) };
  }
  if (type.flags & ts.TypeFlags.Object || type.isIntersection()) return objectSchema(type);
  throw new Error(`No schema for type ${checker.typeToString(type)}`);
}

function objectSchema(type: ts.Type): Schema {
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const property of checker.getPropertiesOfType(type)) {
    const declaration = property.valueDeclaration ?? property.declarations?.[0];
    const propertyType = declaration ? checker.getTypeOfSymbolAtLocation(property, declaration) : checker.getTypeOfSymbol(property);
    const schema = convert(propertyType);
    const description = describe(property);
    properties[property.name] = description ? (schema.$ref ? { description, allOf: [schema] } : { description, ...schema }) : schema;
    if (!(property.flags & ts.SymbolFlags.Optional)) required.push(property.name);
  }
  const index = checker.getIndexInfosOfType(type).filter(info => !(info.keyType.flags & ts.TypeFlags.TemplateLiteral));
  const schema: Schema = { type: "object", properties };
  if (required.length) schema.required = required;
  // Every object may carry the author's own x- fields; anything else unknown is a mistake.
  schema.patternProperties = { "^x-": {} };
  schema.additionalProperties = index.length ? convert(index[0]!.type) : false;
  return schema;
}

const body = convert(missionType);
// The type requires an orbit because the app always has one, but a file may leave it out when the
// satellite flies from an ephemeris (one is then derived); the simulator checks that rule.
const satellite = defs.SatelliteAsset as { required?: string[] };
if (satellite.required) satellite.required = satellite.required.filter(key => key !== "orbit");
const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://sim95.local/schema/scenario.schema.json",
  title: "sim95 scenario",
  description: "A sim95 scenario file. Generated by tools/generate/make-schema.ts from src/core/types.ts; do not edit by hand. See docs/authoring.md.",
  ...body,
  $defs: Object.fromEntries(Object.entries(defs).sort(([a], [b]) => a.localeCompare(b))),
};
const text = `${JSON.stringify(schema, null, 2)}\n`;
if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(out, "utf8"); } catch { /* missing */ }
  if (current !== text) { console.error("schema/scenario.schema.json is out of date: run node tools/generate/make-schema.ts"); process.exit(1); }
  console.log("schema/scenario.schema.json is up to date");
} else {
  writeFileSync(out, text);
  console.log(`Wrote ${out} (${Object.keys(defs).length} definitions)`);
}
