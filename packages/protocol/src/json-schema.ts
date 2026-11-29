import { z } from 'zod';
import { GraphPatchSchema } from './patch.js';

/**
 * Minimal, dependency-free zod -> JSON Schema (draft-07) converter covering
 * exactly the zod constructs used by the GraphPatch / IR schemas. Any other
 * zod type or check throws, so schema drift is caught by tests instead of
 * silently publishing an incomplete tool schema.
 */

export type JsonSchema = { [key: string]: unknown };

function withDescription(schema: z.ZodTypeAny, json: JsonSchema): JsonSchema {
  const description = schema.description;
  if (description && json.description === undefined) {
    return { description, ...json };
  }
  return json;
}

function convertString(schema: z.ZodString): JsonSchema {
  const json: JsonSchema = { type: 'string' };
  for (const check of schema._def.checks) {
    if (check.kind === 'min') json.minLength = check.value;
    else throw new Error(`zodToJsonSchema: unsupported string check "${check.kind}"`);
  }
  return json;
}

function convertNumber(schema: z.ZodNumber): JsonSchema {
  const json: JsonSchema = { type: 'number' };
  for (const check of schema._def.checks) {
    if (check.kind === 'int') {
      json.type = 'integer';
    } else if (check.kind === 'min') {
      if (check.inclusive) json.minimum = check.value;
      else json.exclusiveMinimum = check.value;
    } else {
      throw new Error(`zodToJsonSchema: unsupported number check "${check.kind}"`);
    }
  }
  return json;
}

function isOptionalField(schema: z.ZodTypeAny): boolean {
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault;
}

function convert(schema: z.ZodTypeAny): JsonSchema {
  return withDescription(schema, convertInner(schema));
}

function convertInner(schema: z.ZodTypeAny): JsonSchema {
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as Record<string, z.ZodTypeAny>;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [key, field] of Object.entries(shape)) {
      properties[key] = convert(field);
      if (!isOptionalField(field)) required.push(key);
    }
    return {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false,
    };
  }
  if (schema instanceof z.ZodString) return convertString(schema);
  if (schema instanceof z.ZodNumber) return convertNumber(schema);
  if (schema instanceof z.ZodBoolean) return { type: 'boolean' };
  if (schema instanceof z.ZodLiteral) {
    const value: unknown = schema.value;
    const type =
      typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : undefined;
    if (!type) throw new Error('zodToJsonSchema: unsupported literal value type');
    return { type, const: value };
  }
  if (schema instanceof z.ZodEnum) {
    return { type: 'string', enum: [...(schema.options as string[])] };
  }
  if (schema instanceof z.ZodArray) {
    const json: JsonSchema = { type: 'array', items: convert(schema.element as z.ZodTypeAny) };
    if (schema._def.minLength) json.minItems = schema._def.minLength.value;
    if (schema._def.maxLength || schema._def.exactLength) {
      throw new Error('zodToJsonSchema: unsupported array length constraint');
    }
    return json;
  }
  if (schema instanceof z.ZodRecord) {
    if (!(schema.keySchema instanceof z.ZodString)) {
      throw new Error('zodToJsonSchema: record keys must be strings');
    }
    return { type: 'object', additionalProperties: convert(schema.valueSchema as z.ZodTypeAny) };
  }
  if (schema instanceof z.ZodOptional) {
    return convert(schema.unwrap() as z.ZodTypeAny);
  }
  if (schema instanceof z.ZodDefault) {
    const inner = convert(schema.removeDefault() as z.ZodTypeAny);
    return { ...inner, default: schema._def.defaultValue() };
  }
  if (schema instanceof z.ZodNullable) {
    return { anyOf: [convert(schema.unwrap() as z.ZodTypeAny), { type: 'null' }] };
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const options = schema.options as z.ZodTypeAny[];
    return { oneOf: options.map((opt) => convert(opt)) };
  }
  const typeName = (schema._def as { typeName?: string }).typeName ?? 'unknown';
  throw new Error(`zodToJsonSchema: unsupported zod type "${typeName}"`);
}

/** Converts a supported zod schema to a draft-07 compatible JSON Schema object. */
export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
  return convert(schema);
}

export type GraphPatchJsonSchema = JsonSchema & {
  type: 'object';
  properties: Record<string, JsonSchema>;
  required: string[];
  additionalProperties: false;
};

/**
 * JSON Schema (draft-07 compatible) for `GraphPatch`, generated from the zod
 * schemas so it cannot drift. `ops.items` is a `oneOf` over every op variant.
 */
export const GRAPH_PATCH_JSON_SCHEMA = zodToJsonSchema(GraphPatchSchema) as GraphPatchJsonSchema;
