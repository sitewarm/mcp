import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";
import type { ToolDef } from "./spec.js";

// The OpenAPI document is JSON Schema 2020-12 (OpenAPI 3.1). Unknown keywords are ignored, formats are checked.
const ajv = new Ajv2020({ strict: false, allErrors: true });
(addFormats as unknown as (a: Ajv2020) => void)(ajv);

const compiled = new WeakMap<ToolDef, ValidateFunction>();

/** Checks the arguments of a call against the input schema generated from the spec. Returns a message, or undefined when valid. */
export function validateArgs(tool: ToolDef, args: Record<string, unknown>): string | undefined {
  let v = compiled.get(tool);
  if (!v) {
    v = ajv.compile(tool.inputSchema);
    compiled.set(tool, v);
  }
  if (v(args)) return undefined;
  const msgs = (v.errors ?? []).slice(0, 5).map(describe);
  return `Invalid arguments: ${msgs.join("; ")}.`;
}

function describe(e: ErrorObject): string {
  const where = e.instancePath || "arguments";
  if (e.keyword === "additionalProperties") return `${where} has unknown member ${String((e.params as { additionalProperty?: string }).additionalProperty)}`;
  if (e.keyword === "required") return `${where} is missing ${String((e.params as { missingProperty?: string }).missingProperty)}`;
  if (e.keyword === "enum") return `${where} must be one of ${JSON.stringify((e.params as { allowedValues?: unknown }).allowedValues)}`;
  return `${where} ${e.message ?? "is invalid"}`;
}
