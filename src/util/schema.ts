/**
 * A small JSON Schema validator for tool arguments: the subset the tools use (object, string, integer, number,
 * boolean, array; properties, required, enum, items, minimum, maximum, additionalProperties). It coerces what a model
 * plainly meant ("120" for 120, "true" for true, an object where a string was wanted is written as JSON, a lone item
 * where a list was wanted) and says so; anything else is an error with the path and what was expected, so the model
 * can correct itself.
 */
import { parseLooseJson } from "./json-repair.ts";

export interface JsonSchema {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: readonly (string | number | boolean)[];
  minimum?: number;
  maximum?: number;
  additionalProperties?: boolean;
}

export interface Validated {
  ok: boolean;
  value: unknown;
  errors: string[];
  repairs: string[];
}

export function validate(schema: JsonSchema, value: unknown): Validated {
  const errors: string[] = [];
  const repairs: string[] = [];
  const out = check(schema, value, "", errors, repairs);
  return { ok: errors.length === 0, value: out, errors, repairs };
}

const where = (path: string): string => (path ? `"${path}"` : "the arguments");

function describe(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (typeof value === "string") return `the string ${JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)}`;
  return typeof value === "object" ? "an object" : `${typeof value} ${String(value)}`;
}

function check(schema: JsonSchema, value: unknown, path: string, errors: string[], repairs: string[]): unknown {
  let v = value;
  switch (schema.type) {
    case "object": {
      if (typeof v === "string" && /^\s*\{/.test(v)) {
        try {
          const parsed = parseLooseJson(v);
          if (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value)) {
            v = parsed.value;
            repairs.push(`${where(path)}: read an object given as a JSON string`);
          }
        } catch {
          // reported below
        }
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        errors.push(`${where(path)} must be an object, not ${describe(v)}`);
        return v;
      }
      const input = v as Record<string, unknown>;
      const props = schema.properties ?? {};
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(input)) {
        const sub = props[key];
        const subPath = path ? `${path}.${key}` : key;
        if (!sub) {
          if (schema.additionalProperties === false) {
            repairs.push(`ignored unknown property "${subPath}"`);
            continue;
          }
          out[key] = item;
          continue;
        }
        if (item === null && !(schema.required ?? []).includes(key)) {
          repairs.push(`dropped "${subPath}": null`);
          continue;
        }
        out[key] = check(sub, item, subPath, errors, repairs);
      }
      for (const key of schema.required ?? []) {
        if (!(key in out) || out[key] === undefined) errors.push(`missing required property "${path ? `${path}.${key}` : key}"`);
      }
      return out;
    }
    case "string": {
      if (typeof v === "string") break;
      if (typeof v === "number" || typeof v === "boolean") {
        repairs.push(`${where(path)}: read ${typeof v} ${String(v)} as a string`);
        v = String(v);
        break;
      }
      if (v && typeof v === "object") {
        repairs.push(`${where(path)}: wrote ${Array.isArray(v) ? "an array" : "an object"} given for a string as JSON text`);
        v = `${JSON.stringify(v, null, 2)}\n`;
        break;
      }
      errors.push(`${where(path)} must be a string, not ${describe(v)}`);
      return v;
    }
    case "integer":
    case "number": {
      if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v.trim()))) {
        repairs.push(`${where(path)}: read the string ${JSON.stringify(v)} as a number`);
        v = Number(v.trim());
      }
      if (typeof v !== "number" || !Number.isFinite(v)) {
        errors.push(`${where(path)} must be ${schema.type === "integer" ? "a whole number" : "a number"}, not ${describe(v)}`);
        return v;
      }
      if (schema.type === "integer" && !Number.isInteger(v)) {
        repairs.push(`${where(path)}: rounded ${v} to a whole number`);
        v = Math.round(v);
      }
      const n = v as number;
      if (schema.minimum !== undefined && n < schema.minimum) {
        repairs.push(`${where(path)}: raised ${n} to the minimum, ${schema.minimum}`);
        v = schema.minimum;
      } else if (schema.maximum !== undefined && n > schema.maximum) {
        repairs.push(`${where(path)}: lowered ${n} to the maximum, ${schema.maximum}`);
        v = schema.maximum;
      }
      break;
    }
    case "boolean": {
      if (typeof v === "boolean") break;
      const s = typeof v === "string" ? v.trim().toLowerCase() : typeof v === "number" ? String(v) : null;
      if (s === "true" || s === "yes" || s === "1") v = true;
      else if (s === "false" || s === "no" || s === "0") v = false;
      else {
        errors.push(`${where(path)} must be true or false, not ${describe(v)}`);
        return v;
      }
      repairs.push(`${where(path)}: read ${JSON.stringify(value)} as ${String(v)}`);
      break;
    }
    case "array": {
      if (typeof v === "string" && /^\s*\[/.test(v)) {
        try {
          const parsed = parseLooseJson(v);
          if (Array.isArray(parsed.value)) {
            v = parsed.value;
            repairs.push(`${where(path)}: read an array given as a JSON string`);
          }
        } catch {
          // reported below
        }
      }
      if (!Array.isArray(v)) {
        if (v !== undefined && v !== null && (typeof v === "object" || schema.items?.type === "string")) {
          repairs.push(`${where(path)}: wrapped a single item in a list`);
          v = [v];
        } else {
          errors.push(`${where(path)} must be an array, not ${describe(v)}`);
          return v;
        }
      }
      const items = schema.items;
      return items ? (v as unknown[]).map((item, i) => check(items, item, `${path}[${i}]`, errors, repairs)) : v;
    }
    default:
      break;
  }
  if (schema.enum && !schema.enum.includes(v as string | number | boolean)) {
    const loose = typeof v === "string" ? schema.enum.find((e) => typeof e === "string" && e.toLowerCase() === v.toLowerCase().trim()) : undefined;
    if (loose !== undefined) {
      repairs.push(`${where(path)}: read ${JSON.stringify(v)} as ${JSON.stringify(loose)}`);
      return loose;
    }
    errors.push(`${where(path)} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}, not ${describe(v)}`);
  }
  return v;
}

/** A tool's parameters in a line, for an error message: `path (string, required), limit (integer)`. */
export function summarizeSchema(schema: JsonSchema): string {
  const required = new Set(schema.required ?? []);
  return Object.entries(schema.properties ?? {})
    .map(
      ([name, p]) =>
        `${name} (${p.type ?? "any"}${p.enum ? `: ${p.enum.map((e) => JSON.stringify(e)).join("|")}` : ""}${required.has(name) ? ", required" : ""})`,
    )
    .join(", ");
}
