import { z } from "zod";
import type { MCPJSONSchema } from "@/core/types/mcp";
import { processLog } from "@/core/utils/process-log";

/**
 * Convert MCP JSON Schema to Zod schema
 *
 * This module breaks down the schema conversion into smaller, testable functions.
 * Each function handles a specific schema type or pattern.
 */

/**
 * Convert a basic JSON Schema type to Zod
 */
function convertBasicType(type: string | undefined): z.ZodTypeAny {
  switch (type) {
    case "string":
      return z.string();
    case "number":
    case "integer":
      return z.number();
    case "boolean":
      return z.boolean();
    case "null":
      return z.null();
    default:
      // No recognizable type keyword. Accept anything: as a property this is a
      // value the server never constrained, and constraining it here would
      // reject valid calls. The top-level object guarantee that LLM function
      // calling needs is restored by the caller, not by narrowing here.
      return z.unknown();
  }
}

/**
 * Convert an enum schema to Zod
 */
function convertEnumSchema(enumValues: readonly unknown[]): z.ZodTypeAny {
  // Zod enum requires all values to be strings
  if (enumValues.every((value) => typeof value === "string")) {
    return z.enum(enumValues as [string, ...string[]]);
  }

  // For mixed types or non-string enums, use z.union with z.literal
  const validValues = enumValues.filter(
    (value): value is string | number | boolean | null =>
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean",
  );

  if (validValues.length === 0) {
    return z.unknown();
  }

  if (validValues.length === 1) {
    return z.literal(validValues[0]);
  }

  // Create union of literals
  const unionParts = validValues.map((value) => z.literal(value));
  return z.union([unionParts[0], unionParts[1], ...unionParts.slice(2)] as [
    z.ZodLiteral<string | number | boolean | null>,
    z.ZodLiteral<string | number | boolean | null>,
    ...z.ZodLiteral<string | number | boolean | null>[],
  ]);
}

/**
 * Convert an object schema to Zod
 */
function convertObjectSchema(
  schema: MCPJSONSchema,
  convertSchema: (schema: unknown) => z.ZodTypeAny,
): z.ZodTypeAny {
  // No declared properties means the server did not narrow the argument shape,
  // so keep every key rather than advertising a tool that takes no arguments.
  if (!schema.properties || Object.keys(schema.properties).length === 0) {
    return z.object({}).passthrough();
  }

  const zodShape: Record<string, z.ZodTypeAny> = {};
  const required = new Set(schema.required || []);

  for (const [key, prop] of Object.entries(schema.properties)) {
    const propZodType = convertSchema(prop);
    const isRequired = required.has(key);
    zodShape[key] = isRequired ? propZodType : propZodType.optional();
  }

  const objectSchema = z.object(zodShape);

  // Only an explicit `additionalProperties: false` closes the object. JSON
  // Schema allows extra properties when the keyword is absent, so defaulting to
  // a stripping object would drop arguments the server accepts.
  return schema.additionalProperties === false ? objectSchema.strict() : objectSchema.passthrough();
}

/**
 * Convert an array schema to Zod
 */
function convertArraySchema(
  schema: MCPJSONSchema,
  convertSchema: (schema: unknown) => z.ZodTypeAny,
): z.ZodTypeAny {
  if (schema.items) {
    const itemSchema = convertSchema(schema.items);
    return z.array(itemSchema);
  }
  return z.array(z.unknown());
}

/**
 * Convert a union schema (oneOf/anyOf) to Zod
 */
function convertUnionSchema(
  options: readonly unknown[],
  convertSchema: (schema: unknown) => z.ZodTypeAny,
): z.ZodTypeAny {
  if (options.length === 0) {
    return z.unknown();
  }

  const zodOptions = options.map(convertSchema);
  const first = zodOptions[0];

  if (!first) {
    return z.unknown();
  }

  if (options.length === 1) {
    return first;
  }

  const second = zodOptions[1];
  if (!second) {
    return first;
  }

  if (options.length === 2) {
    return z.union([first, second]);
  }

  return z.union([first, second, ...zodOptions.slice(2)] as [
    z.ZodTypeAny,
    z.ZodTypeAny,
    ...z.ZodTypeAny[],
  ]);
}

/**
 * Convert an allOf schema to Zod (merges all schemas)
 */
function convertAllOfSchema(
  schemas: readonly unknown[],
  convertSchema: (schema: unknown) => z.ZodTypeAny,
): z.ZodTypeAny {
  const zodSchemas = schemas.map(convertSchema);
  return zodSchemas.reduce((acc, zodSchema) => acc.and(zodSchema), z.object({}));
}

/**
 * Check if a type includes "object"
 */
function isObjectType(type: string | readonly string[] | undefined): boolean {
  if (type === "object") {
    return true;
  }
  if (Array.isArray(type)) {
    return type.includes("object");
  }
  return false;
}

/**
 * Check if a type includes "array"
 */
function isArrayType(type: string | readonly string[] | undefined): boolean {
  if (type === "array") {
    return true;
  }
  if (Array.isArray(type)) {
    return type.includes("array");
  }
  return false;
}

/** Read a branch's `properties` object, or an empty one if it has none. */
function branchProperties(branch: Record<string, unknown>): Record<string, unknown> {
  const properties = branch["properties"];
  return typeof properties === "object" && properties !== null
    ? (properties as Record<string, unknown>)
    : {};
}

/** Read a branch's `required` array as a set of field names. */
function branchRequired(branch: Record<string, unknown>): Set<string> {
  const required = branch["required"];
  return new Set(
    Array.isArray(required) ? required.filter((key): key is string => typeof key === "string") : [],
  );
}

function readEnumOrConstValues(schema: Record<string, unknown>): unknown[] | undefined {
  const enumValues = schema["enum"];
  if (Array.isArray(enumValues)) {
    const values: unknown[] = enumValues;
    return values;
  }
  return "const" in schema ? [schema["const"]] : undefined;
}

/**
 * Merge two branches' schema for the same property key.
 *
 * A discriminant field (e.g. `command`) typically differs by `const` per branch —
 * merging by last-branch-wins would silently drop every value but one, so those
 * collapse into an `enum` of every value seen instead. Anything else keeps the
 * first branch's schema for that key: a full structural merge isn't attempted, so
 * that case accepts some precision loss rather than growing a general merger.
 */
function mergeBranchProperty(existing: unknown, incoming: unknown): unknown {
  if (
    typeof existing !== "object" ||
    existing === null ||
    typeof incoming !== "object" ||
    incoming === null
  ) {
    return existing;
  }
  const existingObj = existing as Record<string, unknown>;
  const incomingObj = incoming as Record<string, unknown>;

  const existingValues = readEnumOrConstValues(existingObj);
  const incomingValues = readEnumOrConstValues(incomingObj);
  if (existingValues === undefined || incomingValues === undefined) {
    return existing;
  }

  const { const: _existingConst, enum: _existingEnum, ...rest } = existingObj;
  return { ...rest, enum: [...new Set([...existingValues, ...incomingValues])] };
}

/**
 * Flatten a top-level `oneOf`/`anyOf`/`allOf` into one object schema, and default a
 * missing top-level `type` to `"object"`.
 *
 * A tool's input is always a JSON object. Some producers state it as a combinator
 * instead — a Zod discriminated union serializes to `{ oneOf: [...] }`, for instance —
 * and some omit `type` entirely when they consider it implied by `properties` alone
 * (some MCP servers). Providers like Anthropic reject `input_schema` for either reason:
 * a missing top-level `type`, or `oneOf`/`allOf`/`anyOf` used at the top level at all.
 *
 * Flattening loses the constraint that a field only appears with certain other
 * fields (each combinator branch merges into one permissive object); a field stays
 * `required` only when every branch requires it, since a field required by just one
 * branch could be absent under another.
 */
export function ensureObjectSchemaType(schema: Record<string, unknown>): Record<string, unknown> {
  const branches = schema["oneOf"] ?? schema["anyOf"] ?? schema["allOf"];
  if (!Array.isArray(branches) || branches.length === 0) {
    return schema["type"] === undefined ? { ...schema, type: "object" } : schema;
  }

  const properties: Record<string, unknown> = {};
  let requiredEverywhere: Set<string> | undefined;
  for (const branch of branches) {
    if (typeof branch !== "object" || branch === null) {
      continue;
    }
    const branchObj = branch as Record<string, unknown>;
    for (const [key, value] of Object.entries(branchProperties(branchObj))) {
      properties[key] = key in properties ? mergeBranchProperty(properties[key], value) : value;
    }
    const required = branchRequired(branchObj);
    requiredEverywhere =
      requiredEverywhere === undefined
        ? required
        : new Set([...requiredEverywhere].filter((key) => required.has(key)));
  }

  const { oneOf: _oneOf, anyOf: _anyOf, allOf: _allOf, ...rest } = schema;
  return {
    ...rest,
    type: "object",
    properties,
    ...(requiredEverywhere && requiredEverywhere.size > 0
      ? { required: [...requiredEverywhere] }
      : {}),
  };
}

/**
 * Unwrap MCP SDK's nested `{ jsonSchema: { ... } }` envelope so callers can
 * advertise the server's original schema to the model.
 */
export function unwrapMCPJsonSchema(mcpSchema: unknown): Record<string, unknown> | undefined {
  if (typeof mcpSchema !== "object" || mcpSchema === null) {
    return undefined;
  }
  const schemaObj = mcpSchema as Record<string, unknown>;
  const nestedJsonSchema = schemaObj["jsonSchema"];
  if (
    nestedJsonSchema !== undefined &&
    typeof nestedJsonSchema === "object" &&
    nestedJsonSchema !== null
  ) {
    return unwrapMCPJsonSchema(nestedJsonSchema);
  }
  return ensureObjectSchemaType(schemaObj);
}

/**
 * Main function to convert MCP JSON Schema to Zod schema
 *
 * Unsupported or malformed fragments intentionally degrade to permissive
 * schemas for MCP compatibility. `$ref` is not resolved and becomes
 * `z.unknown()`. This conversion validates shape but does not sandbox an MCP
 * server; configured servers remain trusted executable integrations.
 *
 * @param mcpSchema - The MCP JSON Schema to convert
 * @param toolName - Optional tool name for error messages
 * @returns Zod schema
 */
export function convertMCPSchemaToZod(mcpSchema: unknown, toolName?: string): z.ZodTypeAny {
  // Validate input
  if (typeof mcpSchema !== "object" || mcpSchema === null) {
    // Invalid schema - default to an open object for LLM compatibility
    return z.object({}).passthrough();
  }

  // Handle MCP SDK's nested jsonSchema format
  // The MCP SDK wraps the actual JSON schema inside { jsonSchema: { ... } }
  // We need to unwrap it to get the actual schema with type/properties/required
  const schemaObj = mcpSchema as Record<string, unknown>;
  const nestedJsonSchema = schemaObj["jsonSchema"];
  if (
    nestedJsonSchema !== undefined &&
    typeof nestedJsonSchema === "object" &&
    nestedJsonSchema !== null
  ) {
    // Unwrap the nested jsonSchema
    return convertMCPSchemaToZod(nestedJsonSchema, toolName);
  }

  const schema = mcpSchema as MCPJSONSchema;

  // Handle const values (exact value match)
  if ("const" in schema && schema.const !== undefined) {
    const constValue = schema.const;
    if (
      typeof constValue === "string" ||
      typeof constValue === "number" ||
      typeof constValue === "boolean" ||
      constValue === null
    ) {
      return z.literal(constValue);
    }
    // Complex const values - use unknown
    return z.unknown();
  }

  // Handle $ref (JSON Schema references)
  // Note: Full $ref resolution requires schema registry support
  // For now, log a warning and return unknown
  if (schema.$ref) {
    // $ref is not fully supported - would need a schema registry to resolve
    // Return unknown to allow any value
    processLog("warn", "MCP schema $ref not supported; accepting any value", {
      ref: schema.$ref,
      ...(toolName !== undefined ? { toolName } : {}),
    });
    return z.unknown();
  }

  // Handle object type. `type` is optional in JSON Schema, so `properties`
  // alone also identifies an object — without this a schema like
  // `{ properties: { … } }` would fall through to the unknown-type default and
  // advertise itself to the model as taking no arguments.
  if (isObjectType(schema.type) || (schema.type === undefined && schema.properties !== undefined)) {
    return convertObjectSchema(schema, (nestedSchema) =>
      convertMCPSchemaToZod(nestedSchema, toolName),
    );
  }

  // Handle array type
  if (isArrayType(schema.type)) {
    return convertArraySchema(schema, (nestedSchema) =>
      convertMCPSchemaToZod(nestedSchema, toolName),
    );
  }

  // Handle enum
  if (schema.enum && schema.enum.length > 0) {
    return convertEnumSchema(schema.enum);
  }

  // Handle oneOf
  if (schema.oneOf && Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return convertUnionSchema(schema.oneOf, (nestedSchema) =>
      convertMCPSchemaToZod(nestedSchema, toolName),
    );
  }

  // Handle anyOf
  if (schema.anyOf && Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    return convertUnionSchema(schema.anyOf, (nestedSchema) =>
      convertMCPSchemaToZod(nestedSchema, toolName),
    );
  }

  // Handle allOf
  if (schema.allOf && Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return convertAllOfSchema(schema.allOf, (nestedSchema) =>
      convertMCPSchemaToZod(nestedSchema, toolName),
    );
  }

  // Determine the type
  let type: string | undefined;
  if (Array.isArray(schema.type)) {
    type = schema.type.length > 0 ? (schema.type[0] as string) : undefined;
  } else if (typeof schema.type === "string") {
    type = schema.type;
  } else {
    type = undefined;
  }

  // Get base schema for the type
  let baseSchema = convertBasicType(type);

  // Add description if available (includes format hint for better LLM understanding)
  if (schema.description) {
    const format = (schema as { format?: string }).format;
    const formatHint = format ? ` (format: ${format})` : "";
    baseSchema = baseSchema.describe(`${schema.description}${formatHint}`);
  }

  return baseSchema;
}
