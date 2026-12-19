import type { DropStatus, PinDecision, PinEvaluation } from "./types.js";

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for", "of", "with",
  "by", "from", "up", "about", "into", "over", "after", "is", "are", "was", "were",
  "be", "been", "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "shall", "should", "can", "could", "may", "might", "this", "that", "these", "those",
  "it", "its", "we", "our", "you", "your", "they", "their", "i", "me", "my", "as",
  "if", "then", "than", "so", "when", "where", "which", "who", "what", "how", "all",
  "any", "each", "more", "most", "other", "some", "such", "only", "own", "same", "too",
  "very", "just", "also", "use", "using", "used", "keep", "make", "made", "still", "must"
]);

const NEGATION_PATTERN = /\b(never|don't|dont|do\s+not|cannot|can't|cant|avoid|forbid|forbidden|prohibit|no\s+longer|without|disallow|must\s+not|should\s+not|won't|wont)\b/i;

export function normalizeForMatch(input: string): string {
  return input
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function extractSignificantTerms(text: string): string[] {
  const normalized = normalizeForMatch(text);
  // Preserve code-like identifiers, file paths, versions, and flags
  const rawTokens = normalized.match(/[a-z0-9_./:-]+/g) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawTokens) {
    const cleaned = raw.replace(/^[.:/-]+|[.:/-]+$/g, "");
    if (!cleaned || cleaned.length < 2) continue;
    if (STOPWORDS.has(cleaned)) continue;
    if (/^\d+$/.test(cleaned) && cleaned.length < 2) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      terms.push(cleaned);
    }
  }

  return terms;
}

function tokenPresentInSummary(term: string, summaryLower: string, summaryTokens: Set<string>): boolean {
  if (summaryTokens.has(term)) return true;
  if (term.length >= 4 && summaryLower.includes(term)) return true;
  // Simple plural/stem match for English words (e.g. migration <-> migrations)
  if (term.length >= 5) {
    if (term.endsWith("s") && summaryTokens.has(term.slice(0, -1))) return true;
    if (!term.endsWith("s") && summaryTokens.has(term + "s")) return true;
    if (term.endsWith("ed") && summaryTokens.has(term.slice(0, -2))) return true;
    if (term.endsWith("ing") && summaryTokens.has(term.slice(0, -3))) return true;
  }
  return false;
}

function checkNegationPreserved(pinText: string, summaryText: string, matchedTerms: string[]): string | undefined {
  if (!NEGATION_PATTERN.test(pinText)) return undefined;
  if (matchedTerms.length === 0) return undefined;

  const summaryLower = normalizeForMatch(summaryText);
  // Look for a negation token within 60 chars of any matched key term
  for (const term of matchedTerms) {
    let idx = summaryLower.indexOf(term);
    while (idx !== -1) {
      const windowStart = Math.max(0, idx - 60);
      const windowEnd = Math.min(summaryLower.length, idx + term.length + 40);
      const snippet = summaryLower.slice(windowStart, windowEnd);
      if (NEGATION_PATTERN.test(snippet) || /\bno\b/i.test(snippet)) {
        return undefined;
      }
      idx = summaryLower.indexOf(term, idx + term.length);
    }
  }

  return "Pin contains a prohibition/negation, but no matching negation was found near its terms in the compaction summary.";
}

export function evaluatePinAgainstSummary(pin: PinDecision, summaryText: string): PinEvaluation {
  const normalizedSummary = normalizeForMatch(summaryText);
  const terms = extractSignificantTerms(pin.text);

  if (!normalizedSummary || terms.length === 0) {
    return {
      id: pin.id,
      text: pin.text,
      tags: pin.tags,
      status: normalizedSummary ? "PRESERVED" : "DROPPED",
      coverage: normalizedSummary ? 1 : 0,
      matchedTerms: [],
      missingTerms: normalizedSummary ? [] : terms,
    };
  }

  // Exact verbatim substring check first
  const normalizedPin = normalizeForMatch(pin.text);
  if (normalizedPin.length >= 12 && normalizedSummary.includes(normalizedPin)) {
    return {
      id: pin.id,
      text: pin.text,
      tags: pin.tags,
      status: "PRESERVED",
      coverage: 1,
      matchedTerms: terms,
      missingTerms: [],
    };
  }

  const summaryTokenList = normalizedSummary.match(/[a-z0-9_./:-]+/g) ?? [];
  const summaryTokens = new Set<string>();
  for (const tok of summaryTokenList) {
    const cleaned = tok.replace(/^[.:/-]+|[.:/-]+$/g, "");
    if (cleaned) summaryTokens.add(cleaned);
  }

  const matchedTerms: string[] = [];
  const missingTerms: string[] = [];

  for (const term of terms) {
    if (tokenPresentInSummary(term, normalizedSummary, summaryTokens)) {
      matchedTerms.push(term);
    } else {
      missingTerms.push(term);
    }
  }

  const coverage = terms.length > 0 ? matchedTerms.length / terms.length : 0;
  const negationWarning = checkNegationPreserved(pin.text, summaryText, matchedTerms);

  let status: DropStatus;
  if (coverage < 0.35) {
    status = "DROPPED";
  } else if (coverage < 0.7 || negationWarning) {
    status = "PARTIAL";
  } else {
    status = "PRESERVED";
  }

  return {
    id: pin.id,
    text: pin.text,
    tags: pin.tags,
    status,
    coverage: Math.round(coverage * 100) / 100,
    matchedTerms,
    missingTerms,
    ...(negationWarning ? { negationWarning } : {}),
  };
}

export function evaluateAllPins(pins: PinDecision[], summaryText: string): PinEvaluation[] {
  return pins.map((pin) => evaluatePinAgainstSummary(pin, summaryText));
}
