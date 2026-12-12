import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { novaHomeRoot } from "./nova-home.js";

export type StoredCredentials = {
  apiKey: string;
  defaultModel?: string;
  /** Thinking level chosen with /effort; models without it use their own default. */
  defaultEffort?: string;
};

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Stands in for the key when the CLI is signed in with a Nova account
 * (nova-account.ts): code that passes `credentials.apiKey` on keeps working,
 * and `createNovaClient` turns it into short-lived, renewed access tokens.
 */
export const NOVA_ACCOUNT_KEY = "nova-account";

export function credentialsPath(): string {
  return join(novaHomeRoot(), "credentials.json");
}

/**
 * Single place that owns "how we get the Nova credential": NOVA_API_KEY, else
 * the file. The file holds either an API key (`apiKey`) or a Nova sign-in
 * (`nova`, see nova-account.ts); for a sign-in, `apiKey` is NOVA_ACCOUNT_KEY.
 */
export function readCredentials(): StoredCredentials | null {
  const envApiKey = process.env.NOVA_API_KEY;
  if (envApiKey) {
    return { apiKey: envApiKey, defaultModel: process.env.NOVA_MODEL };
  }
  return readStoredCredentials();
}

/** The file as stored, or {} when absent or malformed. Other Nova apps keep their own fields here too. */
export function readCredentialsFile(): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(credentialsPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function signedInWithNova(file: Record<string, unknown>): boolean {
  const nova = file.nova as Record<string, unknown> | undefined;
  return !!nova && typeof nova === "object" && typeof nova.refresh_token === "string" && !!nova.refresh_token;
}

/** Credentials from the file only, ignoring NOVA_API_KEY; null when absent or malformed. */
export function readStoredCredentials(): StoredCredentials | null {
  const file = readCredentialsFile();
  const { defaultModel, defaultEffort } = file;
  const apiKey =
    typeof file.apiKey === "string" && file.apiKey.trim() ? file.apiKey : signedInWithNova(file) ? NOVA_ACCOUNT_KEY : null;
  if (!apiKey) return null;
  return {
    apiKey,
    defaultModel:
      typeof defaultModel === "string" && defaultModel
        ? defaultModel
        : undefined,
    ...(typeof defaultEffort === "string" && defaultEffort ? { defaultEffort } : {}),
  };
}

/**
 * Writes atomically (temp file + rename) and forces owner-only permissions:
 * `writeFileSync`'s `mode` only applies when it creates the file, so an
 * existing, looser file would otherwise keep its permissions.
 */
export function writeCredentials(credentials: StoredCredentials): void {
  if (credentials.apiKey !== NOVA_ACCOUNT_KEY) {
    // A key replaces whatever was stored, a Nova sign-in included.
    writeCredentialsFile(credentials);
    return;
  }
  // The account marker is not a key: keep the stored sign-in with the new settings.
  const { apiKey: _marker, ...settings } = credentials;
  writeCredentialsFile({ ...settings, nova: readCredentialsFile().nova });
}

/** Writes the whole file (see writeCredentials for the permissions). */
export function writeCredentialsFile(credentials: Record<string, unknown>): void {
  const path = credentialsPath();
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  chmodSync(dir, DIR_MODE);

  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(credentials, null, 2)}\n`, {
      mode: FILE_MODE,
    });
    chmodSync(temp, FILE_MODE);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  chmodSync(path, FILE_MODE);
}

/**
 * Remembers the chosen model next to the stored key. A key that only comes
 * from NOVA_API_KEY is never copied to disk; returns false when there is no
 * stored key to attach the model to.
 */
export function saveDefaultModel(model: string): boolean {
  const stored = readStoredCredentials();
  if (!stored) return false;
  writeCredentials({ ...stored, defaultModel: model });
  return true;
}

/** Remembers the chosen thinking level, like saveDefaultModel. */
export function saveDefaultEffort(effort: string): boolean {
  const stored = readStoredCredentials();
  if (!stored) return false;
  writeCredentials({ ...stored, defaultEffort: effort });
  return true;
}

/** Removes the stored key; returns false when there was none. */
export function deleteCredentials(): boolean {
  try {
    rmSync(credentialsPath());
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
