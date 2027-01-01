import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  searchStoredSessions,
  suggestSessionSearchTerms,
  type SearchSessionsOptions,
  type SessionHit,
} from "../session-search.js";
import { novaHomeRoot } from "../nova-home.js";
import type { ToolDefinition } from "./types.js";

/**
 * Lets an agent search past sessions (its own and other agents', local and
 * remote) so they can build on prior work, find where a decision was made or
 * who owns a task, and then `session/load` the winning one or `send_peer_message`
 * its agent. Remote hits come from the shared remote-sessions manifest.
 */

const DEFAULT_SEARCH_LIMIT = 10;

export const searchSessionsTool: ToolDefinition = {
  name: "search_sessions",
  description:
    "search stored agent sessions by title and transcript text. Covers your own past sessions, other agents' sessions in this Nova home, and (when the manifest is there) sessions of agents on other machines. Returns session summaries with matching excerpts; follow up with session/load or send_peer_message to the agent that owns the hit.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "search terms; whitespace splits them" },
      cwd: {
        type: "string",
        description: "limit to sessions of this workspace directory",
      },
      limit: {
        type: "integer",
        description: "maximum hits to return (default 10, at most 50)",
      },
      include_remote: {
        type: "boolean",
        description:
          "also search sessions advertised by agents on other machines (~/.nova-ai/remote-sessions/manifest.json)",
      },
    },
    required: ["query"],
  },
  // A multi-agent capability like the peer messaging: offered to sessions that
  // can spawn background agents, to keep the tool list of plain chats stable.
  isAvailable: ({ background }) => !!background,
  mutating: false,
  kind: "read",
  async execute(_ctx, args) {
    const query = typeof args.query === "string" ? args.query : "";
    if (!query.trim()) {
      return { error: "search_sessions requires a 'query' argument." };
    }
    const options: SearchSessionsOptions = {
      query,
      ...(typeof args.cwd === "string" && args.cwd.trim()
        ? { cwd: args.cwd.trim() }
        : {}),
      ...(typeof args.limit === "number" && Number.isFinite(args.limit)
        ? { limit: Math.floor(args.limit) }
        : {}),
      ...(args.include_remote === true ? { includeRemote: true } : {}),
    };
    const hits = searchStoredSessions(options);
    if (hits.length === 0) {
      return {
        output: `No sessions match ${JSON.stringify(query)}. Terms searched: ${suggestSessionSearchTerms(
          query,
        ).join(", ")}.`,
      };
    }
    return { output: formatSessionHits(query, hits) };
  },
};

/** Writes this machine's sessions into the shared manifest other agents read. */
export function publishSessionManifest(
  sessionId: string,
  cwd: string,
  title: string | null,
  updatedAt: string,
  host?: string,
): void {
  const dir = join(novaHomeRoot(), "remote-sessions");
  mkdirSync(dir, { recursive: true });
  const manifestPath = join(dir, "manifest.json");
  let entries: unknown[] = [];
  try {
    // merge-manifest is a separate reader concern; writing only replaces our own entry.
    const parsed: unknown = JSON.parse(
      readManifestText(manifestPath) ?? "{}",
    );
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown[] }).entries)) {
      entries = (parsed as { entries: unknown[] }).entries.filter(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { sessionId?: string }).sessionId !== sessionId,
      );
    }
  } catch {
    // unreadable manifest: start fresh rather than failing a session save
  }
  entries.push({
    sessionId,
    cwd,
    title,
    updatedAt,
    origin: "remote",
    ...(host ? { host } : {}),
  });
  try {
    writeFileSync(
      manifestPath,
      JSON.stringify({ generatedAt: new Date().toISOString(), entries }, null, 2),
      "utf8",
    );
  } catch {
    // The manifest is advisory; a failed write must not break a session save.
  }
}

function readManifestText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function formatSessionHits(query: string, hits: SessionHit[]): string {
  const lines = [
    `${hits.length} session${hits.length === 1 ? "" : "s"} matching ${JSON.stringify(
      query,
    )}:`,
    "",
  ];
  for (const hit of hits) {
    lines.push(
      `## ${hit.title ?? hit.sessionId} (${hit.origin ?? "local"}, cwd ${hit.cwd}, updated ${hit.updatedAt})`,
    );
    for (const match of hit.matches) {
      const prefix = match.role ? `[${match.role}] ` : "";
      lines.push(
        match.where === "title"
          ? `  title match: ${match.excerpt}`
          : `  ${prefix}${match.excerpt}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}
