import { challengeFindings, parseChallengeArgs } from "../src/advisory-challenge.ts";
import { simplify } from "../src/review/simplify.ts";
import { Type } from "typebox";
import {
  type AdvisoryVerified,
  type AdvisoryLens,
  concludeLensReview,
  finishAdvisoryReport,
  emptyAdvisoryReport,
  EMPTY_LENS_REVIEW_STATS,
  formatLocation,
  formatRankedFinding,
  runLensVerificationPipeline,
  verifierCandidates,
  DEFAULT_ADVISORY_TOOL_HINTS,
  DEFAULT_ADVISORY_TOOLS,
} from "../src/workflow-advisory-utils.ts";
import type { WorkflowApi, WorkflowMeta } from "../src/types.ts";

// Each mode announces its own phases. A single list would show Apply during advisory runs.
export const meta: WorkflowMeta = {
  name: "refactor-scout",
  description: "Find safe refactors, or use --simplify to review a diff and apply cleanup edits.",
  whenToUse: "Pass a path or module for advice only. When the user wants edits, pass --simplify [path, base branch or PR number] for reuse, simplification, efficiency and altitude reviews followed by one editor.",
};

const ScopeSchema = Type.Object({
  target: Type.String({ description: "Verbatim target path, module, or focus area being scouted." }),
  files: Type.Array(Type.String(), { description: "Repository-relative files in scope." }),
  summary: Type.String({ description: "One-paragraph summary of the scoped code." }),
  conventions: Type.Optional(Type.String({ description: "Relevant project conventions from AGENTS.md / docs." })),
});

const REFACTOR_LENSES: AdvisoryLens[] = [
  { label: "duplication", category: "duplication", text: "Repeated logic, copy-pasted structures, or near-duplicate flows that could share one clearer implementation." },
  { label: "complexity", category: "complexity", text: "Oversized functions, tangled control flow, or abstractions that make local reasoning harder than necessary." },
  { label: "type-safety", category: "type-safety", text: "Weak typing, avoidable casts, unchecked shapes, or places stronger types would prevent mistakes." },
  { label: "boundaries", category: "boundary", text: "Leaky module boundaries, misplaced responsibilities, or imports that couple unrelated layers." },
  { label: "dead-code", category: "dead-code", text: "Unused, obsolete, or redundant code paths that can likely be removed safely." },
  { label: "conventions", category: "conventions", text: "Departures from project conventions, naming, dependency rules, or local idioms." },
];

const PER_LENS = 5;

export default async function run(api: WorkflowApi): Promise<unknown> {
  const { agent, phase, log, progress, args } = api;
  const cleanup = /^--simplify(?:\s+(.+))?$/s.exec(args.trim());
  if (cleanup) return simplify(api, cleanup[1] ?? "");

  const challengeConfig = parseChallengeArgs(args);
  const target = challengeConfig.args || ".";

  phase("Scope");
  const scope = await agent(
    "Establish the scope for an advisory-only refactor scout. Do not edit files.\n" +
      `Target / focus (verbatim): ${target}\n\n` +
      "Inspect repository structure, the target path or module, and relevant AGENTS.md / project docs conventions. " +
      "Return the concrete files that should be considered, a short summary, and any conventions that affect refactor advice. " +
      `This workflow will fan out across ${REFACTOR_LENSES.length} lenses with up to ${PER_LENS} candidates per lens. Structured output only.`,
    { phase: "Scope", label: "scope", tools: DEFAULT_ADVISORY_TOOLS, toolHints: DEFAULT_ADVISORY_TOOL_HINTS, profile: "medium", schema: ScopeSchema },
  );

  if (scope.files.length === 0) {
    return finishAdvisoryReport(emptyAdvisoryReport(
      "No files were identified for refactor scouting.",
      ["Provide a target path, module, or subsystem to scout for refactor opportunities."],
      EMPTY_LENS_REVIEW_STATS,
    ), []);
  }

  progress({ type: "counter", key: "files", label: "files", value: scope.files.length });
  progress({ type: "summary", key: "files", value: scope.files.join(", ") });
  log(`${scope.files.length} files scoped for refactor scouting`);

  const scopeBlock =
    `## Target\n${scope.target}\n\n## Files in scope\n${scope.files.map((file) => `- ${file}`).join("\n")}\n\n` +
    `## Summary\n${scope.summary}\n\n## Conventions\n${scope.conventions ?? "(none noted)"}\n` +
    (challengeConfig.args ? `\n## User instructions (verbatim)\n${challengeConfig.args}\n` : "");

  const pipelineResult = await runLensVerificationPipeline({
    api,
    lenses: REFACTOR_LENSES,
    perLens: PER_LENS,
    finderPrompt: (lens) =>
      `## Refactor-scout finder — ${lens.label}\n\n${scopeBlock}\n` +
      "This workflow is advisory-only: do not edit files and do not propose broad rewrites.\n" +
      `Scout through ONLY this lens:\n${lens.text}\n\n` +
      `Surface up to ${PER_LENS} candidates. Use category exactly "${lens.category}". ` +
      "Each candidate must include a one-line summary, locations, impact on maintainability or future correctness, and an optional safe first recommendation. " +
      "Only include opportunities where a small, reviewable first step is plausible. Structured output only.",
    verifierPrompt: (candidates) =>
      `## Refactor-scout verifier\n\n${scopeBlock}\n` +
      verifierCandidates(candidates, { one: "Candidate", many: "Candidates" }, (candidate) =>
        `Location: ${formatLocation(candidate)}\nCategory: ${candidate.category}\nSummary: ${candidate.summary}\nImpact: ${candidate.impact}\n` +
        `Recommendation: ${candidate.recommendation ?? "(none supplied)"}`) + "\n\n" +
      "Read the relevant files and return CONFIRMED, PLAUSIBLE, NOT_SUBSTANTIATED, or REFUTED. " +
      "Default toward REFUTED if the opportunity is generic, too broad, not evidenced by code, or lacks a safe first step. " +
      "Evidence must quote or cite code. Structured output only.",
  });
  const verified = await challengeFindings(api, pipelineResult.verified, scopeBlock, challengeConfig.options, pipelineResult.coverage);
  return concludeLensReview(api, pipelineResult, verified, {
    files: scope.files.length,
    rank,
    formatFinding: (finding, index) => formatRankedFinding(finding, index, "Safe first step"),
    empty: {
      summary: "No refactor opportunities survived verification.",
      nextSteps: ["Leave the scoped code unchanged unless a human reviewer has additional context."],
    },
    synthesisPrompt: (block, ranked) =>
      `## Synthesis: final refactor-scout report\n\n${ranked.length} opportunities survived independent verification.\n\n${block}\n\n` +
      "Merge findings with the same root cause and rank highest leverage / lowest risk first. " +
      "Select findings by ID. " +
      "Severity is maintenance or future-correctness impact. " +
      "Recommendations must be safe first refactor steps, not rewrites. Include concrete nextSteps for the host developer. Structured output only.",
  });
}

function rank(finding: AdvisoryVerified): number {
  const verdictRank = finding.verdict === "CONFIRMED" ? 0 : 1;
  const categoryRank = finding.category === "dead-code" || finding.category === "conventions" ? 2 : 0;
  return verdictRank + categoryRank;
}
