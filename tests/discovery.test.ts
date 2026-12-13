import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "bun:test";
import { discoverWorkflows } from "../.pi/extensions/pi-workflow-engine/src/discovery.ts";
import { inlineScriptFingerprint } from "../.pi/extensions/pi-workflow-engine/src/inline-workflow.ts";
import { captureWorkflowResumeContext } from "../.pi/extensions/pi-workflow-engine/src/resume-context.ts";
import { scriptErrorLocation } from "../.pi/extensions/pi-workflow-engine/src/script-error-location.ts";
import type { WorkflowApi } from "../.pi/extensions/pi-workflow-engine/src/types.ts";
import { BUILTIN_WORKFLOW_DEFINITIONS } from "../.pi/extensions/pi-workflow-engine/src/workflows.ts";
import { MAX_WORKFLOW_SCRIPT_FILE_BYTES } from "../.pi/extensions/pi-workflow-engine/src/workflow-script-file.ts";

const extensionDir = fileURLToPath(new URL("../.pi/extensions/pi-workflow-engine/", import.meta.url));

test("every built-in workflow has a unique name, an existing file, and file-backed provenance", async () => {
  const workflows = await discoverWorkflows(extensionDir, { refresh: true });
  const names = BUILTIN_WORKFLOW_DEFINITIONS.map(({ module }) => module.meta.name);
  assert.equal(new Set(names).size, names.length, `duplicate built-in workflow names: ${names.join(", ")}`);

  for (const definition of BUILTIN_WORKFLOW_DEFINITIONS) {
    await access(definition.path);
    const workflow = workflows.get(definition.module.meta.name);
    assert.ok(workflow, `expected built-in workflow ${definition.module.meta.name} to be discovered`);
    if (workflow.source.kind !== "file") assert.fail("expected file-backed built-in provenance");
    assert.equal(workflow.source.path, definition.path);
    assert.equal(workflow.source.root, extensionDir);
    assert.match(workflow.source.fingerprint, /^[a-f0-9]{64}$/);
  }
});

test("discoverWorkflows returns defensive cached maps", async () => {
  const first = await discoverWorkflows(extensionDir, { refresh: true });
  const second = await discoverWorkflows(extensionDir);

  assert.notEqual(first, second);
  assert.deepEqual([...first.keys()].sort(), [...second.keys()].sort());
});

test("dynamic workflows default missing descriptions to an empty string", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-"));

  try {
    const workflowDir = join(tempRepo, "workflows");
    await mkdir(workflowDir);
    await writeFile(
      join(workflowDir, "descriptionless.ts"),
      'export const meta = { name: "descriptionless" };\nexport default async function run() { return "ok"; }\n',
    );

    const workflows = await discoverWorkflows(tempRepo, { refresh: true });
    const descriptionless = workflows.get("descriptionless");
    assert.ok(descriptionless, "expected dynamic workflow without meta.description to load");
    assert.equal(descriptionless.meta.description, "");
    assert.deepEqual(descriptionless.source, {
      kind: "unverifiable",
      reason: "dynamic workflow module graphs are not loaded from an immutable source snapshot",
    });
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
  }
});

test("refresh discovers newly added dynamic workflows", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-refresh-"));

  try {
    const workflowDir = join(tempRepo, "workflows");
    await mkdir(workflowDir);

    const before = await discoverWorkflows(tempRepo, { refresh: true });
    assert.equal(before.has("late-workflow"), false);

    await writeFile(
      join(workflowDir, "late-workflow.ts"),
      'export const meta = { name: "late-workflow", description: "late" };\nexport default async function run() { return "ok"; }\n',
    );

    const cached = await discoverWorkflows(tempRepo);
    assert.equal(cached.has("late-workflow"), false);

    const refreshed = await discoverWorkflows(tempRepo, { refresh: true });
    assert.equal(refreshed.has("late-workflow"), true);
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
  }
});

test("dynamic workflows stay non-replayable across refreshes", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-provenance-"));
  const workflowDir = join(tempRepo, "workflows");
  const path = join(workflowDir, "mutable.ts");
  const source = (value: string) =>
    `export const meta = { name: "mutable", description: "" };\nexport default async function run() { return "${value}"; }\n`;
  try {
    await mkdir(workflowDir);
    await writeFile(path, source("one"));
    const first = (await discoverWorkflows(tempRepo, { refresh: true })).get("mutable");
    assert.ok(first);

    await writeFile(path, source("two"));
    const cached = (await discoverWorkflows(tempRepo)).get("mutable");
    const refreshed = (await discoverWorkflows(tempRepo, { refresh: true })).get("mutable");
    assert.ok(cached && refreshed);
    assert.equal(await first.default({} as WorkflowApi), "one");
    assert.equal(await cached.default({} as WorkflowApi), "one");
    const refreshedValue = await refreshed.default({} as WorkflowApi);
    assert.ok(refreshedValue === "one" || refreshedValue === "two");
    assert.deepEqual(refreshed.source, {
      kind: "unverifiable",
      reason: "dynamic workflow module graphs are not loaded from an immutable source snapshot",
    });
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
  }
});

test("dynamic discovery skips bundled workflow basenames in repo workflow dir", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-skip-"));

  try {
    const workflowDir = join(tempRepo, "workflows");
    await mkdir(workflowDir);
    await writeFile(join(workflowDir, "code-review.ts"), 'throw new Error("repo bundled code-review should not import");\n');

    const workflows = await discoverWorkflows(tempRepo, { refresh: true });
    assert.equal(workflows.get("code-review")?.meta.name, "code-review");
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
  }
});

test("user drop-in workflows still load from an injected test directory", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-user-"));
  const tempUserRoot = await mkdtemp(join(tmpdir(), "workflow-engine-user-workflows-"));
  const userWorkflowDir = join(tempUserRoot, "workflows");
  const name = `user-dropin-${Date.now()}`;

  try {
    await mkdir(userWorkflowDir, { recursive: true });
    await writeFile(
      join(userWorkflowDir, `${name}.ts`),
      `export const meta = { name: "${name}", description: "user drop-in" };\nexport default async function run() { return "ok"; }\n`,
    );

    const workflows = await discoverWorkflows(tempRepo, { refresh: true, userWorkflowDir });
    const workflow = workflows.get(name);
    assert.equal(workflow?.meta.description, "user drop-in");
    assert.deepEqual(workflow?.source, {
      kind: "unverifiable",
      reason: "dynamic user workflow dependencies do not have a declared trusted source root",
    });
  } finally {
    await rm(tempUserRoot, { recursive: true, force: true });
    await rm(tempRepo, { recursive: true, force: true });
  }
});

test("saved scripts load from the project then the user dir, after built-ins, with resumable content provenance", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-scripts-"));
  const project = await mkdtemp(join(tmpdir(), "workflow-engine-project-"));
  const userWorkflowDir = join(await mkdtemp(join(tmpdir(), "workflow-engine-user-scripts-")), "workflows");
  const script = (name: string, value: string) =>
    `export const meta = { name: "${name}", description: "${value}" };\nexport default async function run() { return "${value}"; }\n`;
  try {
    const projectWorkflowDir = join(project, ".pi", "workflows");
    await mkdir(projectWorkflowDir, { recursive: true });
    await mkdir(userWorkflowDir, { recursive: true });
    await writeFile(join(projectWorkflowDir, "shared.js"), script("shared", "project"));
    await writeFile(join(projectWorkflowDir, "code-review.js"), script("code-review", "shadow"));
    await writeFile(join(projectWorkflowDir, "broken.js"), "export default async function run() {}\n");
    await writeFile(join(userWorkflowDir, "shared.js"), script("shared", "user"));
    await writeFile(join(userWorkflowDir, "user-only.js"), script("user-only", "user"));

    const workflows = await discoverWorkflows(tempRepo, { refresh: true, userWorkflowDir, projectDir: project });
    const shared = workflows.get("shared");
    assert.equal(shared?.meta.description, "project");
    assert.equal(await shared?.default({} as WorkflowApi), "project");
    assert.deepEqual(shared?.source, {
      kind: "file",
      path: join(projectWorkflowDir, "shared.js"),
      root: projectWorkflowDir,
      fingerprint: inlineScriptFingerprint(script("shared", "project")),
      selfContained: true,
    });
    assert.equal(shared?.inlineScript, undefined, "a saved script resolves by name, so its runs persist no script copy");
    assert.notEqual(workflows.get("code-review")?.meta.description, "shadow");
    assert.equal(workflows.get("user-only")?.meta.description, "user");
    assert.equal(workflows.has("broken"), false);
    if (!shared) throw new Error("expected the project script");
    assert.deepEqual(await captureWorkflowResumeContext(shared), {
      kind: "verified",
      name: "shared",
      sourceFingerprint: inlineScriptFingerprint(script("shared", "project")),
    });

    const withoutProject = await discoverWorkflows(tempRepo, { userWorkflowDir });
    assert.equal(withoutProject.get("shared")?.meta.description, "user", "omitting projectDir skips the project's scripts");
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    await rm(dirname(userWorkflowDir), { recursive: true, force: true });
  }
});

test("a saved script keeps its script-line locator, so its errors map to the file's own lines", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-located-"));
  const project = await mkdtemp(join(tmpdir(), "workflow-engine-located-project-"));
  const projectWorkflowDir = join(project, ".pi", "workflows");
  const source = 'export const meta = { name: "saved-thrower", description: "" };\n\nexport default async function run() {\n  throw new TypeError("saved bug");\n}\n';
  try {
    await mkdir(projectWorkflowDir, { recursive: true });
    await writeFile(join(projectWorkflowDir, "saved-thrower.js"), source);

    const saved = (await discoverWorkflows(tempRepo, { refresh: true, userWorkflowDir: join(project, "no-user-dir"), projectDir: project })).get("saved-thrower");
    const error = await saved?.default({} as WorkflowApi).then(() => undefined, (rejected: unknown) => rejected);

    assert.ok(error instanceof TypeError);
    assert.equal(saved?.locateScriptError?.(error)?.line, 4);
    assert.equal(scriptErrorLocation(error)?.line, 4);
  } finally {
    await rm(tempRepo, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});

test("saved scripts written or edited after discovery resolve by name without a refresh, and a broken one is reported once", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-live-scripts-"));
  const project = await mkdtemp(join(tmpdir(), "workflow-engine-live-project-"));
  const userWorkflowDir = join(await mkdtemp(join(tmpdir(), "workflow-engine-live-user-")), "workflows");
  const projectWorkflowDir = join(project, ".pi", "workflows");
  const script = (value: string) =>
    `export const meta = { name: "late", description: "${value}" };\nexport default async function run() { return "${value}"; }\n`;
  const discover = () => discoverWorkflows(tempRepo, { userWorkflowDir, projectDir: project });
  const notes: string[] = [];
  const consoleError = console.error;
  console.error = (...values: unknown[]) => void notes.push(values.join(" "));
  try {
    await mkdir(projectWorkflowDir, { recursive: true });
    await mkdir(userWorkflowDir, { recursive: true });
    await writeFile(join(projectWorkflowDir, "broken.js"), "export default async function run() {}\n");
    assert.equal((await discoverWorkflows(tempRepo, { refresh: true, userWorkflowDir, projectDir: project })).has("late"), false);

    await writeFile(join(userWorkflowDir, "late.js"), script("user"));
    assert.equal(await (await discover()).get("late")?.default({} as WorkflowApi), "user");

    await writeFile(join(projectWorkflowDir, "late.js"), script("project one"));
    assert.equal(await (await discover()).get("late")?.default({} as WorkflowApi), "project one", "a project script still shadows the user's");

    await writeFile(join(projectWorkflowDir, "late.js"), script("project two"));
    const edited = (await discover()).get("late");
    assert.equal(await edited?.default({} as WorkflowApi), "project two");
    assert.equal(edited?.source.kind === "file" ? edited.source.fingerprint : undefined, inlineScriptFingerprint(script("project two")));

    assert.equal(notes.filter((note) => note.includes("broken.js")).length, 1);
  } finally {
    console.error = consoleError;
    await rm(tempRepo, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
    await rm(dirname(userWorkflowDir), { recursive: true, force: true });
  }
});

test("discovery skips a saved script that is a FIFO or over the size limit instead of stalling", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-bounded-"));
  const project = await mkdtemp(join(tmpdir(), "workflow-engine-bounded-project-"));
  const projectWorkflowDir = join(project, ".pi", "workflows");
  const script = (name: string) => `export const meta = { name: "${name}", description: "" };\nexport default async function run() { return 1; }\n`;
  const notes: string[] = [];
  const consoleError = console.error;
  console.error = (...values: unknown[]) => void notes.push(values.join(" "));
  try {
    await mkdir(projectWorkflowDir, { recursive: true });
    await writeFile(join(projectWorkflowDir, "fine.js"), script("fine"));
    await writeFile(join(projectWorkflowDir, "huge.js"), `${script("huge")}//${"x".repeat(MAX_WORKFLOW_SCRIPT_FILE_BYTES)}\n`);
    // With no writer, reading a FIFO would never return, and discovery runs on every lookup.
    const fifo = spawnSync("mkfifo", [join(projectWorkflowDir, "pipe.js")]).status === 0;

    const workflows = await discoverWorkflows(tempRepo, { refresh: true, userWorkflowDir: join(tempRepo, "no-user-dir"), projectDir: project });

    assert.ok(workflows.has("fine"));
    assert.equal(workflows.has("huge"), false);
    assert.ok(notes.some((note) => note.includes("huge.js") && note.includes("byte limit")));
    if (fifo) assert.ok(notes.some((note) => note.includes("pipe.js") && note.includes("not a regular file")));
  } finally {
    console.error = consoleError;
    await rm(tempRepo, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  }
});

test("default user workflow discovery honors Pi's configured agent directory", async () => {
  const tempRepo = await mkdtemp(join(tmpdir(), "workflow-engine-discovery-agent-dir-"));
  const tempAgentDir = await mkdtemp(join(tmpdir(), "workflow-engine-agent-dir-"));
  const workflowDir = join(tempAgentDir, "workflows");
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = tempAgentDir;
    await mkdir(workflowDir, { recursive: true });
    await writeFile(
      join(workflowDir, "configured-agent-dir.ts"),
      'export const meta = { name: "configured-agent-dir", description: "configured" };\nexport default async function run() { return "ok"; }\n',
    );

    const workflows = await discoverWorkflows(tempRepo, { refresh: true });
    assert.equal(workflows.get("configured-agent-dir")?.meta.description, "configured");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(tempAgentDir, { recursive: true, force: true });
    await rm(tempRepo, { recursive: true, force: true });
  }
});
