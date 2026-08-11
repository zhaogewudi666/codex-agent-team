// Minimal deterministic JSON Schema subset validator.
//
// The repository forbids casual dependencies, so these tests validate provider
// snapshots against the frozen schemas with a small structural checker that
// supports the keywords exercised by the repository's schema snapshot tests:
// type, required, properties, additionalProperties:false, items, enum, const,
// pattern, minLength, maxLength, minimum, maximum, minItems, allOf, anyOf,
// if/then/else, not, and contains.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const schemaCache = new Map();

const schemaUrl = (name) => new URL(`../../../schemas/${name}`, import.meta.url);

export const loadSchema = (name) => {
  if (!schemaCache.has(name)) {
    schemaCache.set(
      name,
      readFile(schemaUrl(name), "utf8").then((raw) => JSON.parse(raw))
    );
  }
  return schemaCache.get(name);
};

const typeMatches = (type, value) => {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "null":
      return value === null;
    default:
      return true;
  }
};

export function collectSchemaErrors(schema, value, path = "$") {
  const errors = [];
  if (!schema || typeof schema !== "object") {
    return errors;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(type, value))) {
      errors.push(`${path}: expected type ${types.join("|")} but received ${describe(value)}`);
      return errors;
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const entry of schema.allOf) {
      errors.push(...collectSchemaErrors(entry, value, path));
    }
  }

  if (Array.isArray(schema.anyOf)
    && !schema.anyOf.some((entry) => collectSchemaErrors(entry, value, path).length === 0)) {
    errors.push(`${path}: expected at least one schema in anyOf to match`);
  }

  if (schema.if && typeof schema.if === "object") {
    const conditionMatches = collectSchemaErrors(schema.if, value, path).length === 0;
    const branch = conditionMatches ? schema.then : schema.else;
    if (branch && typeof branch === "object") {
      errors.push(...collectSchemaErrors(branch, value, path));
    }
  }

  if (schema.not && typeof schema.not === "object"
    && collectSchemaErrors(schema.not, value, path).length === 0) {
    errors.push(`${path}: must not match forbidden schema`);
  }

  if (Object.hasOwn(schema, "const") && value !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)} but received ${describe(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)} but received ${describe(value)}`);
  }

  if (typeof value === "string") {
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: expected pattern ${schema.pattern}`);
    }
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: expected minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: expected maxLength ${schema.maxLength}`);
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: expected minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: expected maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: expected minItems ${schema.minItems}`);
    }
    if (schema.items) {
      value.forEach((entry, index) => {
        errors.push(...collectSchemaErrors(schema.items, entry, `${path}[${index}]`));
      });
    }
    if (schema.contains
      && !value.some((entry, index) => collectSchemaErrors(schema.contains, entry, `${path}[${index}]`).length === 0)) {
      errors.push(`${path}: expected at least one item matching contains`);
    }
  }

  if (typeMatches("object", value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) {
        errors.push(`${path}: missing required property "${key}"`);
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, entry] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        errors.push(...collectSchemaErrors(properties[key], entry, `${path}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected additional property "${key}"`);
      }
    }
  }

  return errors;
}

const describe = (value) => {
  if (value === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

export async function assertMatchesSchema(schemaName, value, label = "value") {
  const schema = await loadSchema(schemaName);
  const errors = collectSchemaErrors(schema, value, "$");
  assert.deepEqual(errors, [], `${label} must match ${schemaName}:\n${errors.join("\n")}`);
}

export const assertWorkerResult = (value, label = "snapshot") =>
  assertMatchesSchema("worker-result.schema.json", value, label);

export const assertTaskPacket = (value, label = "task packet") =>
  assertMatchesSchema("task-packet.schema.json", value, label);
