import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isValidSessionId,
  listStoredSessions,
  sessionDirs,
  type SessionSummary,
} from "./sessions.js";
import { novaHomeRoot } from "./nova-home.js";

/**
 * Search over stored agent sessions: their titles first, then the transcript
 * text itself, scoring by term frequency and recency. A hit returns the
 * session summary plus a short quote per match, so an agent can decide
 * whether to load the session (session/load) or message its owner.
 *
 * The same reader consumes both local session files and *remote session
 * manifest entries* sent as peer messages or written by trusted peer agents
 * into ~/.nova-ai/remote-sessions/, so a workspace's agents across machines
 * (a laptop and a CI box, say) can discover each other's work without a
 * central service: a peer publishes a manifest describing a subset of its
 * session summaries, and the others merge it into their searches.
 */

export type SessionHit = {
  sessionId: string;
  cwd: string;
  title: string | null;
  updatedAt: string;
  /** Relative relevance, higher is better. */
  score: number;
  /** Where the match came from: title, or a transcript turn. */
  matches: Array<{
    where: "title" | "message";
    /** Role and short excerpt for context. */
    role?: string;
    excerpt: string;
  }>;
  /** Set when the hit came from a remote manifest, not this machine. */
  origin?: "local" | "remote";
};

export type SearchSessionsOptions = {
  /** Free-text terms; more than one term matches any of them. */
  query: string;
  /** Restrict to one workspace's sessions. */
  cwd?: string;
  /** Newest first when scores tie. */
  limit?: number;
  /** Include sessions advertised by remote peers. */
  includeRemote?: boolean;
};

export type RemoteSessionManifest = {
  /** Which host the entries came from (informational). */
  host?: string;
  generatedAt?: string;
  entries: Array<SessionSummary & { origin?: "local" | "remote" }>;
};

const MAX_MATCH_EXCERPT_CHARS = 240;
const MAX_MATCHES_PER_SESSION = 5;
const MAX_SCANNED_SESSIONS = 200;
const MAX_SCANNED_MESSAGE_CHARS = 4000;
const MAX_MESSAGES_SCANNED = 200;

/** Merges local sessions with the ones remote peers advertised. */
export function collectSearchableSessions(
  cwd?: string,
  includeRemote = false,
): Array<SessionSummary & { origin: "local" | "remote" }> {
  const local = listStoredSessions(cwd).map((summary) => ({
    ...summary,
    origin: "local" as const,
  }));
  if (!includeRemote) return local;
  const seen = new Set(local.map((entry) => entry.sessionId));
  const remote = readRemoteManifest()
    .filter((entry) => !seen.has(entry.sessionId))
    .filter((entry) => !cwd || entry.cwd === cwd)
    .map((entry) => ({ ...entry, origin: "remote" as const }));
  return [...local, ...remote];
}

/**
 * Search stored sessions by term, newest first on equal relevance. Matching
 * is case-insensitive; whitespace splits the query into terms.
 */
export function searchStoredSessions(
  options: SearchSessionsOptions,
): SessionHit[] {
  const query = options.query.trim();
  if (!query) return [];
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [];
  const limit = Math.max(1, Math.min(50, options.limit ?? 10));
  const pool = collectSearchableSessions(options.cwd, options.includeRemote ?? false);

  const scored: SessionHit[] = [];
  for (const summary of pool.slice(0, MAX_SCANNED_SESSIONS)) {
    const haystack = loadSessionText(summary.sessionId);
    if (!haystack) {
      // Remote manifests only carry summaries; their sessions cannot be
      // transcript-searched, only title-matched.
      const titleScore = terms.flatMap((term) =>
        summary.title?.toLowerCase().includes(term) ? [{ score: 1, where: "title" as const, excerpt: summary.title }] : [],
      );
      if (titleScore.length === 0) continue;
      scored.push({
        sessionId: summary.sessionId,
        cwd: summary.cwd,
        title: summary.title,
        updatedAt: summary.updatedAt,
        score: 1,
        matches: titleScore.slice(0, MAX_MATCHES_PER_SESSION),
        origin: summary.origin,
      });
      continue;
    }

    const matches: SessionHit["matches"] = [];
    let score = 0;
    let titleHits = 0;
    for (const term of terms) {
      if (summary.title?.toLowerCase().includes(term)) {
        titleHits += 1;
        matches.push({ where: "title", excerpt: summary.title });
      }
      for (const hit of matchTranscriptTerm(haystack, term)) {
        score += 1;
        matches.push(hit);
      }
    }
    if (score === 0 && titleHits === 0) continue;
    // A session matching more distinct terms outranks one matching one term
    // many times; recency acts as a light tiebreaker.
    const recencyBoost = Math.max(
      0,
      4 - daysSince(summary.updatedAt) / 30,
    );
    scored.push({
      sessionId: summary.sessionId,
      cwd: summary.cwd,
      title: summary.title,
      updatedAt: summary.updatedAt,
      score: titleHits * 2 + score + recencyBoost,
      matches: matches.slice(0, MAX_MATCHES_PER_SESSION),
      origin: summary.origin,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/** Picks the terms to seed other agents' queries with. */
export function suggestSessionSearchTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length >= 3)
    .slice(0, 8);
}

function matchTranscriptTerm(
  raw: string,
  term: string,
): SessionHit["matches"] {
  const matches: SessionHit["matches"] = [];
  let budget = MAX_MESSAGES_SCANNED;
  for (const line of raw.split("\n")) {
    if (budget <= 0) break;
    if (!line.trim()) continue;
    budget -= 1;
    const parsed: unknown = safeJson(line);
    if (!parsed || typeof parsed !== "object") continue;
    const record = parsed as Record<string, unknown>;
    const kind = typeof record.kind === "string" ? record.kind : "";
    if (kind !== "message" && kind !== "turn") continue;
    const updatedAt = typeof record.updatedAt === "string" ? record.updatedAt : "";
    const messages = Array.isArray(record.messages)
      ? (record.messages as unknown[])
      : record.message
        ? [record.message]
        : [];
    for (const entry of messages) {
      const role = textRole(entry);
      const text = textOf(entry)?.slice(0, MAX_SCANNED_MESSAGE_CHARS);
      if (!text) continue;
      const lower = text.toLowerCase();
      let at = lower.indexOf(term);
      while (at !== -1) {
        matches.push({
          where: "message",
          ...(role ? { role } : {}),
          excerpt: excerpt(text, at, term.length),
        });
        if (matches.length >= MAX_MATCHES_PER_SESSION) return matches;
        at = lower.indexOf(term, at + term.length);
      }
      void updatedAt;
    }
  }
  return matches;
}

/** The transcript text of a stored local session, if it is one of ours. */
function loadSessionText(sessionId: string): string | null {
  if (!isValidSessionId(sessionId)) return null;
  for (const dir of sessionDirs()) {
    try {
      const raw = readFileSync(join(dir, `${sessionId}.jsonl`), "utf8");
      return raw;
    } catch {
      continue;
    }
  }
  return null;
}

/** Reads everything every trusted peer agent has advertised so far. */
function readRemoteManifest(): Array<SessionSummary & { origin?: "remote" }> {
  const path = join(novaHomeRoot(), "remote-sessions", "manifest.json");
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    const manifest = parsed as RemoteSessionManifest | null;
    if (!manifest || !Array.isArray(manifest.entries)) return [];
    return manifest.entries.filter(
      (entry): entry is SessionSummary & { origin?: "remote" } =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as SessionSummary).sessionId === "string" &&
        typeof (entry as SessionSummary).cwd === "string" &&
        isValidSessionId((entry as SessionSummary).sessionId),
    );
  } catch {
    return [];
  }
}

function isPeerMessageSummary(value: unknown): value is SessionSummary {
  const record = value as Record<string, unknown>;
  return (
    typeof record.sessionId === "string" &&
    typeof record.cwd === "string" &&
    typeof record.title === "string" &&
    typeof record.updatedAt === "string"
  );
}

function excerpt(text: string, at: number, termLength: number): string {
  const start = Math.max(0, at - 60);
  const end = Math.min(text.length, at + termLength + 180);
  return `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${
    end < text.length ? "…" : ""
  }`.slice(0, MAX_MATCH_EXCERPT_CHARS);
}

function textRole(entry: unknown): string | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const role = (entry as Record<string, unknown>).role;
  return typeof role === "string" ? role : undefined;
}

function textOf(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (typeof entry !== "object" || entry === null) return undefined;
  const content = (entry as Record<string, unknown>).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" && part !== null && typeof (part as Record<string, unknown>).text === "string"
          ? (part as Record<string, unknown>).text as string
          : "",
      )
      .filter(Boolean)
      .join(" ");
  }
  return undefined;
}

function daysSince(updatedAt: string): number {
  const time = Date.parse(updatedAt);
  if (!Number.isFinite(time)) return 0;
  return (Date.now() - time) / 86_400_000;
}

function safeJson(line: string): unknown {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return null;
  }
}
