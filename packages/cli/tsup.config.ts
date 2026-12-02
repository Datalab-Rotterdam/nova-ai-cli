import { defineConfig } from "tsup";

/*
 * Kept out of the bundle:
 * - nova-ai-skills reads its skills from its own package folder (next to its index.js);
 * - nova-ai-browser-host is run as a separate program (its dist/cli.js), never imported;
 * - react-devtools-core is an optional peer Ink only loads when DEV=true.
 */
const EXTERNAL = [
  "@datalabrotterdam/nova-ai-skills",
  "@datalabrotterdam/nova-ai-browser-host",
  "react-devtools-core",
];
const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  // A command, not a library: no type declarations.
  dts: false,
  // Each mode (TUI, headless, ACP) is a dynamic import; splitting keeps
  // Ink and React out of `--acp`, `-p` and `--version`.
  splitting: true,
  sourcemap: false,
  clean: true,
  shims: false,
  // Everything else is bundled, the agent included, like the standalone
  // binaries (scripts/build-binaries.mjs). Unbundled, a TUI start loaded about
  // 1,200 files (es-toolkit, highlight.js, zod, ajv, …), which took most of
  // the time before the first screen.
  external: EXTERNAL,
  noExternal: [new RegExp(`^(?!(${EXTERNAL.map(escape).join("|")})(/|$)).*`)],
  esbuildOptions(options) {
    // React's production build, as in the binaries.
    options.define = { ...options.define, "process.env.NODE_ENV": '"production"' };
  },
  // Bundled CommonJS packages (React, ws, …) call require() for Node's own modules.
  banner: {
    js: 'import { createRequire as __novaCreateRequire } from "node:module"; const require = __novaCreateRequire(import.meta.url);',
  },
});
