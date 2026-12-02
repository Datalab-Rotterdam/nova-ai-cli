import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { readPackageVersion, resolvePackageJson } from "../../src/core/version.js";

/**
 * A package that bundles another one: its module is not inside the bundled
 * package's folder, which is installed as its dependency instead.
 */
function bundlingPackage(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "nova-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@example/bundler", version: "2.0.0" }));
  mkdirSync(join(root, "dist"));
  const dependency = join(root, "node_modules", "@example", "bundled");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "@example/bundled", version: "1.4.2" }));
  return pathToFileURL(join(root, "dist", "chunk.js")).href;
}

test("finds the package above the module first", (t) => {
  assert.equal(readPackageVersion("@example/bundler", bundlingPackage(t)), "2.0.0");
});

test("a package bundled into another is found as its dependency", (t) => {
  const moduleUrl = bundlingPackage(t);
  assert.equal(readPackageVersion("@example/bundled", moduleUrl), "1.4.2");
  assert.match(resolvePackageJson("@example/bundled", moduleUrl) ?? "", /bundled[\\/]package\.json$/);
});

test("an unknown package has no version", (t) => {
  const moduleUrl = bundlingPackage(t);
  assert.equal(readPackageVersion("@example/missing", moduleUrl), null);
  assert.equal(resolvePackageJson("@example/missing", moduleUrl), null);
});
