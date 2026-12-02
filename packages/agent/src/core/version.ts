import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { standalone } from "./standalone.js";

export const AGENT_PACKAGE_NAME = "@datalabrotterdam/nova-ai-agent";

/**
 * A package's version, read at runtime so semantic-release's final version
 * wins. Walks up from `moduleUrl` to the package.json named `packageName`:
 * sources, compiled tests and bundles sit at different depths below it.
 * Defaults to this (the agent) package. When the module is bundled into
 * another package (the CLI bundles the agent), the package is resolved as a
 * dependency instead. A standalone binary has no package.json on disk, so its
 * build embeds the versions.
 */
export function readPackageVersion(
  packageName: string = AGENT_PACKAGE_NAME,
  moduleUrl: string = import.meta.url,
): string | null {
  const binary = standalone();
  if (binary) return binary.versions[packageName] ?? null;
  let directory = dirname(fileURLToPath(moduleUrl));
  for (let depth = 0; depth < 10; depth++) {
    const candidate = join(directory, "package.json");
    if (existsSync(candidate)) {
      try {
        const metadata: unknown = JSON.parse(readFileSync(candidate, "utf8"));
        if (
          metadata &&
          typeof metadata === "object" &&
          (metadata as { name?: unknown }).name === packageName &&
          typeof (metadata as { version?: unknown }).version === "string"
        ) {
          return (metadata as { version: string }).version;
        }
      } catch {
        // not readable; keep looking further up
      }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return versionOf(resolvePackageJson(packageName, moduleUrl));
}

/** `<package>/package.json` resolved like an import from `moduleUrl`, or null. */
export function resolvePackageJson(packageName: string, moduleUrl: string): string | null {
  try {
    return createRequire(moduleUrl).resolve(`${packageName}/package.json`);
  } catch {
    return null;
  }
}

function versionOf(path: string | null): string | null {
  if (!path) return null;
  try {
    const metadata: unknown = JSON.parse(readFileSync(path, "utf8"));
    const version = metadata && typeof metadata === "object" ? (metadata as { version?: unknown }).version : undefined;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
}
