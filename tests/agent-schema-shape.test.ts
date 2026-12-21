import assert from "node:assert/strict";
import { test } from "bun:test";
import { Type } from "typebox";
import { agentSchemaProblem } from "../.pi/extensions/pi-workflow-engine/src/structured-output.ts";

test("agentSchemaProblem accepts object roots and composed roots it cannot judge", () => {
  assert.equal(agentSchemaProblem(Type.Object({ items: Type.Array(Type.String()), note: Type.Optional(Type.String()) })), undefined);
  assert.equal(agentSchemaProblem({ type: "object", properties: { a: { type: "string" } }, required: ["a"] }), undefined);
  assert.equal(agentSchemaProblem({ type: "object" }), undefined);
  assert.equal(agentSchemaProblem(Type.Union([Type.Object({ a: Type.String() }), Type.Object({ b: Type.String() })])), undefined);
  assert.equal(agentSchemaProblem({ $ref: "#/defs/x" }), undefined);
});

test("agentSchemaProblem names a list or scalar root, a bare property map, a non-schema, and required keys with no property", () => {
  assert.match(agentSchemaProblem(Type.Array(Type.String())) ?? "", /root must be Type\.Object\(\{ \.\.\. \}\), not an array schema; wrap it, e\.g\. Type\.Object\(\{ items: Type\.Array\(\.\.\.\) \}\)/);
  assert.match(agentSchemaProblem(Type.String()) ?? "", /not a string schema/);
  assert.match(agentSchemaProblem({ file: Type.String(), line: Type.Number() }) ?? "", /bare property map; wrap it in Type\.Object/);
  assert.match(agentSchemaProblem("Findings") ?? "", /must be a TypeBox schema .*received a string/);
  assert.match(agentSchemaProblem([Type.String()]) ?? "", /received an array/);
  assert.match(agentSchemaProblem(null) ?? "", /received null/);
  assert.equal(
    agentSchemaProblem({ type: "object", properties: { file: { type: "string" } }, required: ["file", "summary", "line"] }),
    'agent() schema requires "summary", "line" but declares no such properties',
  );
});

test("agentSchemaProblem passes a schema it cannot read rather than throwing", () => {
  const hostile = new Proxy({}, { get: () => { throw new Error("trap"); }, has: () => { throw new Error("trap"); } });
  assert.equal(agentSchemaProblem(hostile), undefined);
});

test("agentSchemaProblem names a root that can only be a literal, an enum or a union of non-objects", () => {
  assert.match(agentSchemaProblem(Type.Literal("yes")) ?? "", /not a string schema/);
  assert.match(agentSchemaProblem(Type.Enum(["yes", "no"])) ?? "", /not an enum;/);
  assert.match(agentSchemaProblem({ const: 3 }) ?? "", /not a literal;/);
  assert.match(agentSchemaProblem(Type.Union([Type.Literal("yes"), Type.Literal("no")])) ?? "", /not a union of non-object schemas/);
  assert.match(agentSchemaProblem(Type.Union([Type.String(), Type.Null()])) ?? "", /not a union of non-object schemas/);
  assert.match(agentSchemaProblem(Type.Union([Type.Array(Type.String()), Type.Null()])) ?? "", /not a union of non-object schemas/);
  assert.equal(agentSchemaProblem(Type.Union([Type.Object({ a: Type.String() }), Type.Null()])), undefined);
  assert.equal(agentSchemaProblem({ enum: [{ a: 1 }] }), undefined);
});

test("agentSchemaProblem lets a required key declared outside properties through", () => {
  assert.equal(agentSchemaProblem({ type: "object", additionalProperties: { type: "string" }, required: ["name"] }), undefined);
  assert.equal(agentSchemaProblem({ type: "object", patternProperties: { "^n": { type: "string" } }, required: ["name"] }), undefined);
  assert.equal(agentSchemaProblem({ type: "object", allOf: [{ properties: { name: { type: "string" } } }], required: ["name"] }), undefined);
  assert.equal(agentSchemaProblem(Type.Record(Type.String(), Type.Number())), undefined);
  assert.equal(agentSchemaProblem(Type.Intersect([Type.Object({ a: Type.String() }), Type.Object({ b: Type.String() })])), undefined);
  assert.match(
    agentSchemaProblem({ type: "object", additionalProperties: false, properties: {}, required: ["name"] }) ?? "",
    /requires "name" but declares no such property/,
  );
});

test("agentSchemaProblem names a bare property map whose fields are named like schema keywords", () => {
  for (const field of ["type", "enum", "const", "$ref", "anyOf", "title", "required"]) {
    assert.match(agentSchemaProblem({ [field]: Type.String(), summary: Type.String() }) ?? "", /bare property map/, field);
  }
  assert.match(agentSchemaProblem({ type: Type.Union([Type.Literal("bug"), Type.Literal("nit")]) }) ?? "", /bare property map/);
  assert.equal(agentSchemaProblem({ not: { type: "string" } }), undefined);
});
