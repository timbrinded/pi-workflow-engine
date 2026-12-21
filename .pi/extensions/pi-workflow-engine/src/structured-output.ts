export const MAX_SCHEMA_REPAIR_ATTEMPTS = 2;
export const STRUCTURED_OUTPUT_ERROR_CODE = "WORKFLOW_STRUCTURED_OUTPUT_NONCOMPLIANCE";

export interface StructuredOutputErrorDetails {
  readonly agentLabel: string;
  readonly promptAttempts: number;
  readonly repairAttempts: number;
  /** The start of the agent's last text, to see why it failed; transcript only, never a run record. */
  readonly excerpt?: string;
}

/** Recoverable failure raised when a schema agent never calls `final_answer`. */
export class WorkflowStructuredOutputError extends Error {
  readonly name = "WorkflowStructuredOutputError";
  readonly code = STRUCTURED_OUTPUT_ERROR_CODE;
  readonly details: StructuredOutputErrorDetails;

  constructor(agentLabel: string, repairAttempts: number, excerpt?: string) {
    const promptAttempts = repairAttempts + 1;
    super(
      `Schema agent "${agentLabel}" did not call final_answer after ${promptAttempts} prompt attempts (${repairAttempts} repairs).`,
    );
    this.details = { agentLabel, promptAttempts, repairAttempts, ...(excerpt === undefined ? {} : { excerpt }) };
  }

  toJSON(): {
    readonly name: string;
    readonly message: string;
    readonly code: string;
    readonly details: StructuredOutputErrorDetails;
  } {
    return { name: this.name, message: this.message, code: this.code, details: this.details };
  }
}

const SCHEMA_COMPOSITION_KEYWORDS = ["anyOf", "oneOf", "allOf", "not", "$ref", "enum", "const"] as const;

/**
 * Why `agent()`'s `schema` can never be answered, or undefined. `final_answer` takes it as its parameters, which
 * providers need to be an object, so a list or scalar root, a bare property map (a forgotten `Type.Object`), or a
 * `required` key with no property only fails after the agent has run. Reports the unmistakable cases only: a
 * composed root (`anyOf`, `allOf`, `$ref`, ...) passes through, as does anything it cannot read.
 */
export function agentSchemaProblem(schema: unknown): string | undefined {
  try {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
      return `agent() schema must be a TypeBox schema such as Type.Object({ ... }); received ${describeSchemaValue(schema)}`;
    }
    const type: unknown = Reflect.get(schema, "type");
    if (typeof type === "string" && type !== "object") {
      return `agent() schema root must be Type.Object({ ... }), not ${/^[aeiou]/i.test(type) ? "an" : "a"} ${type} schema; wrap it, e.g. Type.Object({ items: Type.Array(...) })`;
    }
    if (type === undefined) {
      return looksLikePropertyMap(schema)
        ? "agent() schema looks like a bare property map; wrap it in Type.Object({ ... })"
        : undefined;
    }
    if (type !== "object") return undefined;
    const required: unknown = Reflect.get(schema, "required");
    if (!Array.isArray(required)) return undefined;
    const properties: unknown = Reflect.get(schema, "properties");
    const declared = typeof properties === "object" && properties !== null ? properties : {};
    const missing = required.filter((key): key is string => typeof key === "string" && !Object.hasOwn(declared, key));
    if (missing.length === 0) return undefined;
    return `agent() schema requires ${missing.map((key) => JSON.stringify(key)).join(", ")} but declares no such propert${missing.length === 1 ? "y" : "ies"}`;
  } catch {
    return undefined;
  }
}

function looksLikePropertyMap(schema: object): boolean {
  if (SCHEMA_COMPOSITION_KEYWORDS.some((keyword) => Reflect.has(schema, keyword))) return false;
  const values = Object.values(schema);
  return values.length > 0 && values.every((value) =>
    typeof value === "object" && value !== null && !Array.isArray(value) &&
    (typeof Reflect.get(value, "type") === "string" || SCHEMA_COMPOSITION_KEYWORDS.some((keyword) => Reflect.has(value, keyword))),
  );
}

function describeSchemaValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}
