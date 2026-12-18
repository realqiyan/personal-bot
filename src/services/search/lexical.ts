const zhSegmenter = new Intl.Segmenter("zh", { granularity: "word" });
const cjkSinglePattern = /^[\u4e00-\u9fff]$/;
const cjkWordPattern = /^[\u4e00-\u9fff]{2,4}$/;
const asciiIdentifierPattern = /[A-Za-z0-9][A-Za-z0-9_.-]*[A-Za-z0-9]/g;

const stopWords = new Set([
  // Chinese function, interrogative, and temporal filler words
  "的", "了", "吗", "呢", "吧", "啊", "呀", "着", "过", "是", "在", "有", "和", "与", "或",
  "也", "都", "就", "还", "要", "把", "被", "对", "给", "从", "到", "为", "向", "个", "两",
  "一", "二", "三", "这", "那", "其", "之", "中", "上", "下", "里", "来", "去", "做", "用",
  "怎么", "怎样", "如何", "什么", "哪些", "哪儿", "哪里", "为什么", "是否", "要不要", "能不能",
  "可以", "应该", "需要", "这个", "那个", "这些", "那些", "一下", "一个", "一些", "我们", "你们",
  "他们", "自己", "目前", "现在", "以前", "之前", "之后", "以后", "后来", "当初", "已经", "一直",
  "有没有", "还是", "或者", "如果", "那么", "关于", "一下", "进行", "通过",
  // English function words
  "the", "a", "an", "is", "are", "was", "were", "be", "been", "to", "of", "in", "on", "at",
  "for", "with", "and", "or", "not", "how", "what", "why", "when", "where", "which", "who",
  "should", "can", "could", "would", "do", "does", "did", "we", "you", "it", "this", "that",
]);

export interface LexicalTerm {
  text: string;
  weight: number;
  core: boolean;
}

export interface LexicalQuery {
  raw: string;
  lower: string;
  exact: boolean;
  /** Primary terms used for scoring (already deduplicated). */
  terms: LexicalTerm[];
  /** Terms used for fast OR candidate pre-filtering via ripgrep. */
  prefilterTerms: string[];
  /** Minimum weighted score ratio required for a lexical match in non-exact mode. */
  minScore: number;
  /** Total core term weight used to normalize coverage. */
  totalCoreWeight: number;
}

function termWeight(text: string): number {
  if (/^[a-z0-9][a-z0-9_.-]*$/.test(text)) {
    if (text.includes("-") || text.includes("_") || text.includes(".")) return 2.2;
    return text.length >= 4 ? 1.8 : 1.5;
  }
  if (text.length >= 3) return 1.8;
  if (text.length === 2) return 1.5;
  return 0.7;
}

/**
 * Analyze a search query into lexical terms using Node's built-in ICU Chinese word segmenter,
 * preserving compound ASCII identifiers (e.g. siri-bridge) and joining adjacent CJK characters
 * that ICU splits (e.g. 减+持 -> 减持, 期+权 -> 期权).
 */
export function analyzeLexicalQuery(query: string, exact: boolean): LexicalQuery {
  const raw = query.trim();
  const lower = raw.toLowerCase();
  if (!lower) {
    return { raw, lower, exact, terms: [], prefilterTerms: [], minScore: 0, totalCoreWeight: 0 };
  }
  if (exact) {
    const weight = termWeight(lower);
    return {
      raw,
      lower,
      exact: true,
      terms: [{ text: lower, weight, core: true }],
      prefilterTerms: [lower],
      minScore: weight,
      totalCoreWeight: weight,
    };
  }

  const seen = new Map<string, LexicalTerm>();
  const add = (candidate: string, core = true, weightBoost = 1) => {
    const cleaned = candidate.trim().toLowerCase();
    if (!cleaned) return;
    const w = termWeight(cleaned) * weightBoost;
    const prev = seen.get(cleaned);
    if (!prev || w > prev.weight || (core && !prev.core)) {
      seen.set(cleaned, { text: cleaned, weight: prev ? Math.max(prev.weight, w) : w, core: prev ? prev.core || core : core });
    }
  };

  // 1. Preserve compound ASCII identifiers (siri-bridge, PBOT_MESSAGE_BUSY, 513050, etc.).
  for (const match of raw.matchAll(asciiIdentifierPattern)) {
    const ident = match[0].toLowerCase();
    if (!stopWords.has(ident)) add(ident, true);
  }

  // 2. Preserve explicit whitespace-delimited short CJK tokens (e.g. "BABA 减持" -> "减持").
  const whitespaceParts = raw.split(/\s+/).filter(Boolean);
  for (const part of whitespaceParts) {
    const cleaned = part.replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, "");
    if (cjkWordPattern.test(cleaned) && !stopWords.has(cleaned)) {
      add(cleaned, true, 1.1);
    }
  }

  // 3. Segment with Intl.Segmenter("zh") and combine adjacent non-stop single CJK chars into bigrams.
  const segments = [...zhSegmenter.segment(raw)]
    .filter(item => item.isWordLike)
    .map(item => item.segment.toLowerCase());

  const nonStopSegments: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const current = segments[i]!;
    if (stopWords.has(current)) continue;
    nonStopSegments.push(current);

    if (cjkSinglePattern.test(current)) {
      const next = segments[i + 1];
      if (next && cjkSinglePattern.test(next) && !stopWords.has(next)) {
        add(current + next, true);
        i++;
        continue;
      }
      // Keep standalone single CJK char as non-core unless nothing else exists.
      add(current, false);
    } else {
      add(current, true);
    }
  }

  // If stop-word filtering dropped everything (e.g. user literally searched "为什么"), keep all segments.
  let terms = [...seen.values()];
  const hasCore = terms.some(item => item.core);
  if (!hasCore) {
    if (terms.length > 0) {
      terms = terms.map(item => ({ ...item, core: true }));
    } else if (segments.length > 0) {
      for (const seg of new Set(segments)) add(seg, true);
      terms = [...seen.values()];
    } else {
      terms = [{ text: lower, weight: termWeight(lower), core: true }];
    }
  }

  // Drop weak single-char CJK tokens when stronger core terms exist.
  const coreTerms = terms.filter(item => item.core);
  if (coreTerms.length > 0) {
    terms = coreTerms;
  }

  // Sort longest/highest-weight first for deterministic scoring and prefilter priority.
  terms.sort((a, b) => b.weight - a.weight || b.text.length - a.text.length || a.text.localeCompare(b.text));
  const capped = terms.slice(0, 12);
  const totalCoreWeight = capped.reduce((sum, item) => sum + item.weight, 0);

  // Require full coverage for 1-term queries; for 2+ terms allow partial recall when weighted coverage is meaningful,
  // while preferring full matches strongly via coverage multiplier in scoreTextMatch.
  const minScore = capped.length === 1
    ? capped[0]!.weight
    : capped.length === 2
      ? Math.min(capped[0]!.weight, capped[1]!.weight)
      : Math.max(totalCoreWeight * 0.38, capped[0]!.weight);

  // Pick compact distinct prefilter terms (drop sub-tokens whose parent compound is already less inclusive,
  // or rather prefer shorter base words? No: for OR prefilter, keeping the core terms up to 10 covers all candidates).
  const prefilterTerms = capped.map(item => item.text).slice(0, 10);

  return {
    raw,
    lower,
    exact: false,
    terms: capped,
    prefilterTerms,
    minScore,
    totalCoreWeight,
  };
}

export interface TextMatchScore {
  matched: boolean;
  score: number;
  matchedTokens: string[];
  exactPhrase: boolean;
}

/** Score a lowercased text against an analyzed lexical query. */
export function scoreTextMatch(lowerText: string, query: LexicalQuery): TextMatchScore {
  if (!query.terms.length) {
    return { matched: true, score: 1, matchedTokens: [], exactPhrase: false };
  }
  if (query.exact) {
    const hit = lowerText.includes(query.lower);
    return {
      matched: hit,
      score: hit ? query.totalCoreWeight : 0,
      matchedTokens: hit ? [query.lower] : [],
      exactPhrase: hit,
    };
  }

  let matchedWeight = 0;
  const matchedTokens: string[] = [];
  for (const term of query.terms) {
    if (lowerText.includes(term.text)) {
      matchedWeight += term.weight;
      matchedTokens.push(term.text);
    }
  }
  if (!matchedTokens.length) {
    return { matched: false, score: 0, matchedTokens: [], exactPhrase: false };
  }

  const exactPhrase = query.lower.length >= 2 && lowerText.includes(query.lower);
  const coverage = query.totalCoreWeight > 0 ? matchedWeight / query.totalCoreWeight : 0;

  // For >= 3 core terms, require at least 2 matched terms unless exact phrase matched.
  const meetsCount = query.terms.length >= 3
    ? matchedTokens.length >= 2 || exactPhrase
    : matchedWeight >= query.minScore || exactPhrase;

  if (!meetsCount) {
    return { matched: false, score: 0, matchedTokens: [], exactPhrase: false };
  }

  // Reward full coverage and exact phrase match strongly so multi-word queries rank complete matches first.
  const fullCoverageBonus = matchedTokens.length === query.terms.length ? 1.5 : 1;
  const phraseBonus = exactPhrase ? 0.5 : 0;
  const normalized = Number(((coverage * fullCoverageBonus) + phraseBonus).toFixed(4));
  return {
    matched: true,
    score: normalized,
    matchedTokens,
    exactPhrase,
  };
}
