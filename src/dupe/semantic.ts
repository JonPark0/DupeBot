import type { LinkItem } from '../detect/collect.ts';
import type { SemanticJudge } from '../semantic/judge.ts';
import type { GuildSettings, MessageRef, SemanticCandidate, Store } from '../store/types.ts';
import { isOwnRecentRepost } from './detector.ts';

export interface SemanticOptions {
  windowDays: number;
  maxCandidates: number;
  minSimilarity: number;
  minConfidence: number;
}

export interface SemanticMatch {
  candidate: SemanticCandidate;
  confidence: number;
}

/** What the check decided and why, for the log. Holds IDs and numbers only, never page text. */
export type SemanticOutcome =
  | { result: 'skipped'; why: 'off' | 'no-title' | 'unavailable' | 'allowlisted' }
  | { result: 'no-candidates' }
  | { result: 'no-answer'; candidates: number; bestSimilarity: number }
  | { result: 'no-match'; candidates: number; bestSimilarity: number }
  | { result: 'low-confidence'; candidates: number; bestSimilarity: number; confidence: number; candidateId: string }
  | { result: 'match'; candidates: number; bestSimilarity: number; confidence: number; candidateId: string };

/** One log line for an outcome. */
export function describeOutcome(messageId: string, outcome: SemanticOutcome, minConfidence: number): string {
  const head = `[semantic] ${messageId}`;
  switch (outcome.result) {
    case 'skipped':
      return `${head}: skipped (${outcome.why})`;
    case 'no-candidates':
      return `${head}: no similar earlier link, not asked`;
    case 'no-answer':
      return `${head}: ${outcome.candidates} candidate(s), best similarity ${outcome.bestSimilarity.toFixed(2)}, no usable answer`;
    case 'no-match':
      return `${head}: ${outcome.candidates} candidate(s), best similarity ${outcome.bestSimilarity.toFixed(2)}, judged different`;
    case 'low-confidence':
      return `${head}: ${outcome.candidates} candidate(s), best similarity ${outcome.bestSimilarity.toFixed(2)}, closest ${outcome.candidateId} at confidence ${outcome.confidence.toFixed(2)} < ${minConfidence}, not flagged`;
    case 'match':
      return `${head}: ${outcome.candidates} candidate(s), best similarity ${outcome.bestSimilarity.toFixed(2)}, same as ${outcome.candidateId} (confidence ${outcome.confidence.toFixed(2)})`;
  }
}

function hostOf(normalized: string): string {
  return normalized.split(/[/?:]/)[0];
}

/**
 * Second opinion for a link that matched nothing exactly: shortlist recent links with similar
 * preview text (pg_trgm), then let Claude decide whether one is the same story. Any failure
 * along the way means "no match".
 */
export async function findSemanticMatch(
  store: Store,
  judge: SemanticJudge,
  ref: MessageRef,
  link: LinkItem,
  settings: GuildSettings,
  options: SemanticOptions,
  report?: (outcome: SemanticOutcome) => void,
): Promise<SemanticMatch | null> {
  const done = (outcome: SemanticOutcome, match: SemanticMatch | null = null) => {
    report?.(outcome);
    return match;
  };
  if (!settings.semanticEnabled) return done({ result: 'skipped', why: 'off' });
  if (!link.title) return done({ result: 'skipped', why: 'no-title' });
  if (!judge.isAvailable()) return done({ result: 'skipped', why: 'unavailable' });
  const text = [link.title, link.description].filter(Boolean).join(' ');
  if (await store.isAllowlisted(ref.guildId, { kind: 'url', key: link.key, dhash: null, title: null, description: null }, 0)) {
    return done({ result: 'skipped', why: 'allowlisted' });
  }
  const candidates = (
    await store.semanticCandidates(ref, text, {
      sinceDays: options.windowDays,
      limit: options.maxCandidates,
      minSimilarity: options.minSimilarity,
      excludeKeys: [link.key],
    })
  ).filter((candidate) => !isOwnRecentRepost(ref, candidate, settings.sameAuthorMinutes));
  if (candidates.length === 0) return done({ result: 'no-candidates' });
  const seen = { candidates: candidates.length, bestSimilarity: Math.max(...candidates.map((c) => c.similarity)) };

  const { answered, verdict } = await judge.ask(
    { host: hostOf(link.normalized), title: link.title, description: link.description },
    candidates.map((candidate) => ({ title: candidate.title, description: candidate.description })),
  );
  if (!verdict) return done({ result: answered ? 'no-match' : 'no-answer', ...seen });
  const candidate = candidates[verdict.index];
  const found = { ...seen, confidence: verdict.confidence, candidateId: candidate.messageId };
  if (verdict.confidence < options.minConfidence) return done({ result: 'low-confidence', ...found });
  return done({ result: 'match', ...found }, { candidate, confidence: verdict.confidence });
}
