import { z, type ZodTypeAny } from "zod";

/**
 * The object schema a tool is advertised with over MCP.
 *
 * The MCP SDK lists a tool's parameters only when its input is a plain
 * z.object. Anything else, such as an object with a refine, a default, an
 * intersection or a discriminated union, goes out as an empty parameter list,
 * and an assistant then has no way to know what to send. Calls still worked
 * when it guessed, because the registry validates against the real schema.
 *
 * This flattens a tool's input into the one object that names every field it
 * can take. It only describes: the registry still validates each call against
 * the tool's own schema, refines and all, before anything runs.
 */
export function advertisedSchema(schema: ZodTypeAny): z.AnyZodObject {
  const flat = flatten(schema);
  return flat ? (fresh(flat, new Set()) as z.AnyZodObject) : z.object({}).passthrough();
}

/**
 * A copy of the schema in which no two places share an instance.
 *
 * The JSON Schema converter the MCP SDK uses writes a schema it has already
 * seen as a "$ref" to the first place it appeared. Fellowship reuses one id
 * schema, one date schema and one text schema everywhere, so a tool went out
 * with fields such as { "to": { "$ref": "#/properties/from" } }: correct, but
 * an assistant reading the list sees a pointer where the field should be.
 * Copying every node gives each field its own definition. A lazy schema is
 * left as it is, because it is recursive and a recursive shape needs the ref.
 */
function fresh(schema: ZodTypeAny, seen: Set<ZodTypeAny>): ZodTypeAny {
  if (typeName(schema) === "ZodLazy" || seen.has(schema)) return schema;
  seen.add(schema);
  const def = { ...(schema._def as Record<string, unknown>) };
  const copy = (value: unknown): unknown =>
    value instanceof z.ZodType ? fresh(value as ZodTypeAny, seen) : value;

  for (const key of ["innerType", "schema", "type", "left", "right", "in", "out", "keyType", "valueType"]) {
    if (key in def) def[key] = copy(def[key]);
  }
  if (typeName(schema) === "ZodObject") {
    const shape = Object.fromEntries(
      Object.entries((schema as z.AnyZodObject).shape as Record<string, ZodTypeAny>).map(
        ([key, field]) => [key, fresh(field, seen)],
      ),
    );
    def["shape"] = () => shape;
  }
  if (Array.isArray(def["options"])) def["options"] = (def["options"] as unknown[]).map(copy);
  if (def["optionsMap"] instanceof Map) {
    def["optionsMap"] = new Map(
      [...(def["optionsMap"] as Map<unknown, ZodTypeAny>)].map(([key, option]) => [key, copy(option)]),
    );
  }
  if (Array.isArray(def["items"])) def["items"] = (def["items"] as unknown[]).map(copy);

  seen.delete(schema);
  const Schema = schema.constructor as new (def: unknown) => ZodTypeAny;
  return new Schema(def);
}

function typeName(schema: ZodTypeAny): string {
  return (schema._def as { typeName?: string }).typeName ?? "";
}

function flatten(schema: ZodTypeAny): z.AnyZodObject | null {
  const def = schema._def as Record<string, unknown>;
  switch (typeName(schema)) {
    case "ZodObject":
      return schema as z.AnyZodObject;
    case "ZodEffects":
      return flatten(def["schema"] as ZodTypeAny);
    case "ZodDefault":
    case "ZodOptional":
    case "ZodNullable":
    case "ZodReadonly":
    case "ZodBranded":
    case "ZodCatch":
      return flatten(def["innerType"] as ZodTypeAny);
    case "ZodPipeline":
      return flatten(def["in"] as ZodTypeAny);
    case "ZodLazy":
      return flatten((def["getter"] as () => ZodTypeAny)());
    case "ZodIntersection": {
      const left = flatten(def["left"] as ZodTypeAny);
      const right = flatten(def["right"] as ZodTypeAny);
      if (!left || !right) return left ?? right;
      return left.merge(right);
    }
    case "ZodUnion":
    case "ZodDiscriminatedUnion": {
      const raw = def["options"] as ZodTypeAny[] | Map<unknown, ZodTypeAny>;
      const options = (Array.isArray(raw) ? raw : [...raw.values()])
        .map(flatten)
        .filter((option): option is z.AnyZodObject => option !== null);
      return options.length > 0 ? unionOfObjects(options) : null;
    }
    default:
      return null;
  }
}

/**
 * Every field any branch takes. A field is required only when every branch
 * requires it, as the discriminator is; one that differs between branches is
 * advertised as either.
 */
function unionOfObjects(options: z.AnyZodObject[]): z.AnyZodObject {
  const fields = new Map<string, ZodTypeAny[]>();
  for (const option of options) {
    for (const [key, field] of Object.entries(option.shape as Record<string, ZodTypeAny>)) {
      fields.set(key, [...(fields.get(key) ?? []), field]);
    }
  }

  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, variants] of fields) {
    const required =
      variants.length === options.length && variants.every((variant) => !variant.isOptional());
    // Optional is said once, on the merged field, rather than inside each branch.
    const bare = variants.map((variant) =>
      variant instanceof z.ZodOptional ? (variant.unwrap() as ZodTypeAny) : variant,
    );
    const signatures = bare.map(signature);
    const distinct = bare.filter((_, index) => signatures.indexOf(signatures[index]!) === index);
    let merged =
      distinct.length === 1
        ? distinct[0]!
        : z.union(distinct as unknown as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
    const description = variants.find((variant) => variant.description)?.description;
    if (description && !merged.description) merged = merged.describe(description);
    shape[key] = required ? merged : merged.optional();
  }
  return z.object(shape);
}

/** Two branches that declare a field the same way get one entry, not a union of twins. */
function signature(schema: ZodTypeAny): string {
  try {
    return JSON.stringify(schema._def);
  } catch {
    return String(Math.random());
  }
}
