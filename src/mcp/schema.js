const { AjvJsonSchemaValidator } = require("@modelcontextprotocol/sdk/validation/ajv");

const SCHEMA_LIMITS = { bytes: 64 * 1024, nodes: 2048, depth: 32 };
const ARGUMENT_LIMITS = { bytes: 256 * 1024, nodes: 10000, depth: 32 };
const DIALECTS = new Set([
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft/2020-12/schema"
]);
const TYPES = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);
const KEYWORDS = new Set([
  "$schema", "type", "title", "description", "default", "examples", "properties", "required", "additionalProperties",
  "items", "minProperties", "maxProperties", "minItems", "maxItems", "minLength", "maxLength",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "enum", "const"
]);
const COUNT_KEYWORDS = [
  "minProperties", "maxProperties", "minItems", "maxItems", "minLength", "maxLength"
];
const NUMBER_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"];
// Parameter names reach the model verbatim (annotations are stripped, names cannot be), so they are limited to
// identifier-like text that cannot carry instructions.
const PROPERTY_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isScalar = value => value === null || ["string", "number", "boolean"].includes(typeof value);

// Copy JSON without prototypes: AJV must not treat inherited properties as input.
function copyJson(value, limits) {
  let bytes = 0;
  let nodes = 0;
  const add = count => {
    bytes += count;
    if (bytes > limits.bytes) throw new Error("size limit");
  };
  const stringBytes = string => {
    if (string.length > limits.bytes) throw new Error("size limit");
    return Buffer.byteLength(JSON.stringify(string), "utf8");
  };
  function copy(item, depth) {
    if (++nodes > limits.nodes || depth > limits.depth) throw new Error("structure limit");
    if (item === null || typeof item === "boolean") {
      add(item === null ? 4 : item ? 4 : 5);
      return item;
    }
    if (typeof item === "string") {
      add(stringBytes(item));
      return item;
    }
    if (typeof item === "number" && Number.isFinite(item)) {
      add(Buffer.byteLength(JSON.stringify(item), "utf8"));
      return item;
    }
    if (typeof item !== "object") throw new Error("not JSON");
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new Error("not JSON");
    }
    if (Object.getOwnPropertySymbols(item).length) throw new Error("not JSON");
    if (array && item.length > limits.nodes - nodes) throw new Error("structure limit");
    const keys = Object.keys(item);
    if (keys.length > limits.nodes - nodes) throw new Error("structure limit");
    const ownNames = Object.getOwnPropertyNames(item);
    if (ownNames.length !== keys.length + (array ? 1 : 0)) throw new Error("not JSON");
    if (array && (keys.length !== item.length || keys.some((key, index) => key !== String(index)))) {
      throw new Error("not JSON");
    }
    add(2 + Math.max(0, keys.length - 1));
    const result = array ? [] : Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !has(descriptor, "value")) throw new Error("not JSON");
      if (!array) {
        if (++nodes > limits.nodes) throw new Error("structure limit");
        add(stringBytes(key) + 1);
      }
      result[key] = copy(descriptor.value, depth + 1);
    }
    return result;
  }
  return copy(value, 0);
}

function checkSchema(schema, root = false) {
  if (!isObject(schema)) throw new Error("Each schema must be an object.");
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key)) throw new Error("Unsupported schema keyword.");
  }
  if (has(schema, "$schema") && (!root || !DIALECTS.has(schema.$schema))) {
    throw new Error("Unsupported schema dialect.");
  }
  if ((root && schema.type !== "object") || (has(schema, "type") && !TYPES.has(schema.type))) {
    throw new Error(root ? "The root schema must have type object." : "Invalid schema type.");
  }
  for (const key of ["title", "description"]) {
    if (has(schema, key) && typeof schema[key] !== "string") throw new Error("Invalid schema annotation.");
  }
  if (has(schema, "examples") && !Array.isArray(schema.examples)) throw new Error("Invalid schema examples.");
  for (const key of COUNT_KEYWORDS) {
    if (has(schema, key) && (!Number.isSafeInteger(schema[key]) || schema[key] < 0)) {
      throw new Error("Invalid non-negative integer constraint.");
    }
  }
  for (const key of NUMBER_KEYWORDS) {
    if (has(schema, key) && typeof schema[key] !== "number") throw new Error("Invalid numeric constraint.");
  }
  if (has(schema, "properties")) {
    if (!isObject(schema.properties) || Object.keys(schema.properties).length > 64 ||
        has(schema.properties, "__proto__")) {
      throw new Error("Invalid or unsupported properties.");
    }
    if (Object.keys(schema.properties).some(name => !PROPERTY_NAME.test(name))) {
      throw new Error("Property names must be 1 to 64 letters, digits, '_', '.' or '-'.");
    }
    for (const child of Object.values(schema.properties)) checkSchema(child);
  }
  if (has(schema, "required")) {
    const required = schema.required;
    if (!Array.isArray(required) || required.length > 64 ||
        required.some(name => typeof name !== "string" || !PROPERTY_NAME.test(name)) ||
        new Set(required).size !== required.length) {
      throw new Error("Invalid required list.");
    }
  }
  if (has(schema, "items")) checkSchema(schema.items);
  if (has(schema, "additionalProperties") && typeof schema.additionalProperties !== "boolean") {
    checkSchema(schema.additionalProperties);
  }
  if (has(schema, "const") && !isScalar(schema.const)) throw new Error("Const must be a scalar.");
  if (has(schema, "enum")) {
    if (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.length > 32 ||
        schema.enum.some(value => !isScalar(value)) ||
        new Set(schema.enum.map(value => JSON.stringify(value))).size !== schema.enum.length) {
      throw new Error("Enum must contain 1 to 32 distinct scalar values.");
    }
  }
}

// Compiled validators keyed by the normalized schema text. Tool schemas are recompiled for every chat turn otherwise,
// and an AJV compile costs far more than the copy and serialization used as the key. Least recently used go first.
const MAX_COMPILED = 256;
const compiled = new Map();

function compileMcpInputSchema(schema) {
  let normalized;
  try {
    normalized = copyJson(schema, SCHEMA_LIMITS);
  } catch {
    throw new Error("Invalid MCP input schema: expected bounded JSON.");
  }
  const key = JSON.stringify(normalized);
  const cached = compiled.get(key);
  if (cached) {
    compiled.delete(key);
    compiled.set(key, cached);
    return cached;
  }
  const parse = compileNormalized(normalized);
  if (compiled.size >= MAX_COMPILED) compiled.delete(compiled.keys().next().value);
  compiled.set(key, parse);
  return parse;
}

function compileNormalized(normalized) {
  try {
    checkSchema(normalized, true);
  } catch (error) {
    throw new Error(`Invalid MCP input schema: ${error.message}`, { cause: error });
  }
  delete normalized.$schema;
  let validate;
  try {
    validate = new AjvJsonSchemaValidator().getValidator(normalized);
  } catch {
    throw new Error("Invalid MCP input schema: compilation failed.");
  }
  return args => {
    let data;
    try {
      data = copyJson(args, ARGUMENT_LIMITS);
    } catch {
      throw new Error("Invalid MCP arguments: expected bounded JSON.");
    }
    try {
      if (validate(data).valid) return args;
    } catch {
      throw new Error("Invalid MCP arguments: validation failed.");
    }
    throw new Error("Invalid MCP arguments: input does not match the schema.");
  };
}

module.exports = { compileMcpInputSchema };
