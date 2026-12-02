/**
 * Schema-aware record templates. Builds a starting record from its lexicon
 * doc, with placeholders for the required properties. Datetimes become the
 * {{$now}} variable, filled in at create time.
 */

export interface LexiconDoc {
  id: string;
  defs?: Record<string, Record<string, unknown>>;
  [k: string]: unknown;
}

const MAX_TEMPLATE_DEPTH = 3;
const NOW_VARIABLE = "{{$now}}";

type SchemaNode = Record<string, unknown>;

function asNode(value: unknown): SchemaNode | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as SchemaNode)
    : null;
}

/** Resolve a local ref ("#name") against the doc's defs. */
function resolveRef(ref: unknown, defs: SchemaNode): SchemaNode | null {
  if (typeof ref !== "string" || !ref.startsWith("#")) return null;
  return asNode(defs[ref.slice(1)]);
}

/** Build a placeholder value for a single schema property. */
function valueForProperty(prop: SchemaNode, defs: SchemaNode, depth: number): unknown {
  switch (prop.type) {
    case "string": {
      if (typeof prop.const === "string") return prop.const;
      if (prop.format === "datetime") return NOW_VARIABLE;
      return typeof prop.default === "string" ? prop.default : "";
    }
    case "integer":
      if (typeof prop.const === "number") return prop.const;
      if (typeof prop.default === "number") return prop.default;
      return typeof prop.minimum === "number" ? prop.minimum : 0;
    case "boolean":
      if (typeof prop.const === "boolean") return prop.const;
      return typeof prop.default === "boolean" ? prop.default : false;
    case "array":
      return [];
    case "object":
      return depth > 0 ? buildObject(prop, defs, depth - 1) : {};
    case "ref": {
      const resolved = resolveRef(prop.ref, defs);
      return resolved && depth > 0
        ? valueForProperty(resolved, defs, depth - 1)
        : {};
    }
    default:
      // union, blob, bytes, cid-link, unknown, external refs, ...
      return {};
  }
}

/** Build an object scaffold from an object schema node (required props only). */
function buildObject(node: SchemaNode, defs: SchemaNode, depth: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const properties = asNode(node.properties);
  if (!properties) return result;
  const required = Array.isArray(node.required)
    ? node.required.filter((r): r is string => typeof r === "string")
    : [];
  for (const name of required) {
    const prop = asNode(properties[name]);
    if (prop) result[name] = valueForProperty(prop, defs, depth);
  }
  return result;
}

/** The minimal template when no lexicon doc resolves. */
export function generateRecordTemplate(collection: string): Record<string, unknown> {
  return { $type: collection, createdAt: NOW_VARIABLE };
}

/**
 * Generate a record template from a resolved lexicon schema, or null when
 * the doc's main def is not a record type.
 */
export function generateSchemaTemplate(
  collection: string,
  doc: LexiconDoc,
): Record<string, unknown> | null {
  const defs = asNode(doc.defs);
  if (!defs) return null;
  const main = asNode(defs.main);
  if (!main || main.type !== "record") return null;
  const recordSchema = asNode(main.record);
  if (!recordSchema || recordSchema.type !== "object") return null;
  const properties = asNode(recordSchema.properties);
  if (!properties) return null;

  const scaffold = buildObject(recordSchema, defs, MAX_TEMPLATE_DEPTH);

  // Include commonly-filled optional fields.
  for (const name of ["text", "createdAt"]) {
    if (!(name in scaffold)) {
      const prop = asNode(properties[name]);
      if (prop) scaffold[name] = valueForProperty(prop, defs, MAX_TEMPLATE_DEPTH);
    }
  }

  return { $type: collection, ...scaffold };
}

/** Replace {{$now}} everywhere in a record, at create time. */
export function resolveTemplateVariables(value: unknown): unknown {
  if (value === NOW_VARIABLE) return new Date().toISOString();
  if (Array.isArray(value)) return value.map(resolveTemplateVariables);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        resolveTemplateVariables(v),
      ]),
    );
  }
  return value;
}

/**
 * True when what a composer would submit differs from where it started.
 * `text` is the text-mode field and the key it writes into, when that mode
 * is on.
 */
export function draftChanged(
  baseline: string | null,
  json: string | null,
  text: { key: string; value: string } | null,
): boolean {
  if (baseline === null || json === null) return false;
  if (!text) return json !== baseline;
  try {
    const record = JSON.parse(json) as Record<string, unknown>;
    record[text.key] = text.value;
    return JSON.stringify(record, null, 2) !== baseline;
  } catch {
    return true;
  }
}
