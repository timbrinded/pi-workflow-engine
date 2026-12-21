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
 * Why `agent()`'s `schema` cannot work as `final_answer`'s parameters, or undefined. Providers need those to be an
 * object, so a root that can only be a list or scalar (a list, scalar, literal or enum, or a union of only those) or a
 * bare property map (a forgotten `Type.Object`) fails only after the agent has run; a `required` key that `properties`,
 * the only place the root declares keys, does not declare is a typo. Reports the unmistakable cases only: a root that
 * may be an object passes, as does one that declares keys elsewhere (`allOf`, `patternProperties`, a schema-valued
 * `additionalProperties`, ...), and anything it cannot read.
 */
export function agentSchemaProblem(schema: unknown): string | undefined {
  try {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
      return `agent() schema must be a TypeBox schema such as Type.Object({ ... }); received ${describeSchemaValue(schema)}`;
    }
    const nonObject = nonObjectRoot(schema);
    if (nonObject !== undefined) {
      return `agent() schema root must be Type.Object({ ... }), not ${nonObject}; wrap it, e.g. Type.Object({ items: Type.Array(...) })`;
    }
    const type: unknown = Reflect.get(schema, "type");
    if (looksLikePropertyMap(schema)) return "agent() schema looks like a bare property map; wrap it in Type.Object({ ... })";
    if (type !== "object" || declaresKeysOutsideProperties(schema)) return undefined;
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

/** What a root that can only be a list or scalar is ("an array schema", "an enum"), or undefined when it may be an object. */
function nonObjectRoot(schema: object): string | undefined {
  const type: unknown = Reflect.get(schema, "type");
  if (typeof type === "string") return type === "object" ? undefined : `${/^[aeiou]/i.test(type) ? "an" : "a"} ${type} schema`;
  if (type !== undefined) return undefined;
  if (Reflect.has(schema, "const")) return isObjectValue(Reflect.get(schema, "const")) ? undefined : "a literal";
  const values: unknown = Reflect.get(schema, "enum");
  if (Array.isArray(values)) return values.some(isObjectValue) ? undefined : "an enum";
  for (const keyword of ["anyOf", "oneOf"]) {
    const branches: unknown = Reflect.get(schema, keyword);
    if (Array.isArray(branches) && branches.length > 0 && branches.every((branch) =>
      typeof branch === "object" && branch !== null && !Array.isArray(branch) && nonObjectRoot(branch) !== undefined
    )) {
      return "a union of non-object schemas";
    }
  }
  return undefined;
}

const KEY_DECLARING_KEYWORDS = ["allOf", "anyOf", "oneOf", "$ref", "if", "patternProperties", "dependentSchemas", "unevaluatedProperties"] as const;

/** Whether an object root may declare keys beyond `properties`, so a `required` key missing there can still be answered. */
function declaresKeysOutsideProperties(schema: object): boolean {
  if (KEY_DECLARING_KEYWORDS.some((keyword) => Reflect.has(schema, keyword))) return true;
  const additional: unknown = Reflect.get(schema, "additionalProperties");
  return additional !== undefined && additional !== false;
}

function isObjectValue(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether every value is itself a schema, as in `{ file: Type.String(), type: Type.String() }`. A field may be named
 * like a schema keyword, but the keywords that make a root one hold a string or a list there. `not` and `const` can
 * hold a schema-shaped value of their own, so a root with only those is left alone.
 */
function looksLikePropertyMap(schema: object): boolean {
  const entries = Object.entries(schema);
  return entries.some(([key]) => key !== "not" && key !== "const") && entries.every(([, value]) => looksLikeSchema(value));
}

function looksLikeSchema(value: unknown): boolean {
  return isObjectValue(value) &&
    (typeof Reflect.get(value, "type") === "string" || SCHEMA_COMPOSITION_KEYWORDS.some((keyword) => Reflect.has(value, keyword)));
}

function describeSchemaValue(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}
