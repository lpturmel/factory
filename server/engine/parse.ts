import type { ChecklistItemResult, MergePolicy, SpecQuestion } from "../../shared/types.ts";

export interface ParsedSpecOutput {
  verdict: "READY" | "NEEDS-INFO";
  mergePolicy: MergePolicy;
  scopeReason: string;
  definitionOfDone: string[];
  questions: SpecQuestion[];
  rawText: string;
}

export function parseSpecOutput(text: string): ParsedSpecOutput {
  const verdictMatch = /^\s*Verdict\s*:\s*(READY|NEEDS-INFO)\b/im.exec(text);
  const verdict: "READY" | "NEEDS-INFO" =
    verdictMatch && verdictMatch[1].toUpperCase() === "NEEDS-INFO" ? "NEEDS-INFO" : "READY";

  const mergeMatch = /^\s*Merge\s*:\s*(auto-merge|human-review)\b/im.exec(text);
  // Conservative default: if spec didn't explicitly flag auto-merge, ask human for review.
  const mergePolicy: MergePolicy =
    mergeMatch && mergeMatch[1].toLowerCase() === "auto-merge" ? "auto-merge" : "human-review";

  const reasonMatch = /^\s*Scope-Reason\s*:\s*(.+)$/im.exec(text);
  const scopeReason = reasonMatch
    ? reasonMatch[1].trim()
    : mergePolicy === "auto-merge"
      ? "Small, low-risk isolated change."
      : "Non-trivial scope — requesting human review before merging.";

  const definitionOfDone = parseDefinitionOfDone(text);
  const questions = parseQuestionsSection(text);

  return {
    verdict: questions.length > 0 && verdict === "NEEDS-INFO" ? "NEEDS-INFO" : verdict,
    mergePolicy,
    scopeReason,
    definitionOfDone,
    questions,
    rawText: text.trim(),
  };
}

export function parseDefinitionOfDone(text: string): string[] {
  const block = extractMarkdownSection(text, /^Definition of Done$/i);
  if (!block) return [];
  const items: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(line);
    if (m && m[1].trim()) items.push(m[1].trim());
  }
  return items;
}

function extractMarkdownSection(text: string, headingNameRe: RegExp): string | null {
  const lines = text.split(/\r?\n/);
  let capturing = false;
  const buf: string[] = [];
  for (const line of lines) {
    const h = /^##\s+(.+)$/.exec(line);
    if (h) {
      if (capturing) break;
      if (headingNameRe.test(h[1].trim())) {
        capturing = true;
      }
      continue;
    }
    if (capturing) buf.push(line);
  }
  return capturing ? buf.join("\n") : null;
}

export function parseQuestionsSection(text: string): SpecQuestion[] {
  const block = extractMarkdownSection(text, /^Questions$/i);
  if (!block) return [];
  const questions: SpecQuestion[] = [];
  let current: SpecQuestion | null = null;

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const qMatch = /^(?:\d+[.)]|Q\d+[:.])\s+(.+)$/.exec(line);
    if (qMatch) {
      if (current) questions.push(current);
      current = {
        id: `q-${questions.length + 1}`,
        question: qMatch[1].trim(),
        options: [],
      };
      continue;
    }
    const optMatch = /^[-*]\s+(.+)$/.exec(line);
    if (optMatch && current) {
      current.options.push(optMatch[1].trim());
    }
  }
  if (current) questions.push(current);
  return questions.slice(0, 3);
}

export function parseBuildWhatChanged(text: string): string[] {
  const block = extractMarkdownSection(text, /^(?:What changed|Summary)$/i) ?? text;
  const bullets: string[] = [];
  for (const rawLine of block.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+(.+)$/.exec(rawLine);
    if (m && m[1].trim()) bullets.push(m[1].trim());
  }
  return bullets.slice(0, 6);
}

export interface ParsedReviewOutput {
  verdict: "PASS" | "FAIL";
  summary: string;
  findings: ChecklistItemResult[];
  downgradedToHumanReview: boolean;
  downgradeReason?: string;
}

export function parseReviewOutput(text: string, requiredItems: string[] = []): ParsedReviewOutput {
  const verdictMatch = /^\s*Verdict\s*:\s*(PASS|FAIL)\b/im.exec(text);
  const summaryMatch = /^\s*Summary\s*:\s*(.+)$/im.exec(text);
  const downgradeMatch = /^\s*Scope-Downgrade\s*:\s*(.+)$/im.exec(text);

  const findings: ChecklistItemResult[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const m = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/.exec(rawLine);
    if (!m) continue;
    const passed = m[1].toLowerCase() === "x";
    const rest = m[2].trim();
    const sepIdx = rest.indexOf(" — ");
    const dashIdx = sepIdx === -1 ? rest.indexOf(" - ") : sepIdx;
    if (dashIdx > 0) {
      findings.push({
        item: rest.slice(0, dashIdx).trim(),
        passed,
        finding: rest.slice(dashIdx + 3).trim(),
      });
    } else {
      findings.push({ item: rest, passed, finding: "" });
    }
  }

  // In Goal Loop mode, every required checklist item must be accounted for and passed.
  let allRequiredPassed = true;
  if (requiredItems.length > 0) {
    if (findings.length === 0) {
      allRequiredPassed = false;
    } else {
      allRequiredPassed = findings.every((f) => f.passed) && findings.length >= requiredItems.length;
    }
  }

  let verdict: "PASS" | "FAIL" = verdictMatch && verdictMatch[1].toUpperCase() === "PASS" ? "PASS" : "FAIL";
  if (findings.some((f) => !f.passed) || !allRequiredPassed) {
    verdict = "FAIL";
  }

  const downgradeVal = downgradeMatch?.[1]?.trim();
  const downgradedToHumanReview = Boolean(
    downgradeVal && !/^(none|no|false|n\/a)$/i.test(downgradeVal),
  );

  const failedCount = findings.filter((f) => !f.passed).length;
  let fallbackSummary: string;
  if (verdict === "PASS") {
    fallbackSummary = `Passed (${findings.filter((f) => f.passed).length}/${findings.length || 1} checks verified).`;
  } else if (failedCount > 0) {
    fallbackSummary = `Needs fixes (${failedCount} issue(s) found).`;
  } else if (!verdictMatch && findings.length === 0) {
    fallbackSummary = "Reviewer output could not be parsed (missing Verdict and checklist findings).";
  } else if (!allRequiredPassed && requiredItems.length > 0) {
    fallbackSummary = `Incomplete review (${findings.length}/${requiredItems.length} required Definition of Done items verified).`;
  } else {
    fallbackSummary = "Reviewer returned FAIL without specific unchecked items.";
  }

  const summary = summaryMatch?.[1]?.trim() || fallbackSummary;

  return {
    verdict,
    summary,
    findings,
    downgradedToHumanReview,
    downgradeReason: downgradedToHumanReview ? downgradeVal : undefined,
  };
}
