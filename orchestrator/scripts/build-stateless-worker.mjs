import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const orchestratorDir = resolve(__dirname, "..");
const settingsRepo = resolve(orchestratorDir, "src/server/repositories/settings.ts");
const geminiUsageRepo = resolve(orchestratorDir, "src/server/repositories/gemini-usage.ts");

/** Names a module exports, read from source so a stub never drifts from the real module. */
function exportedNames(file) {
  const source = readFileSync(file, "utf8");
  const names = new Set();
  for (const match of source.matchAll(
    /export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/g,
  ))
    names.add(match[1]);
  return [...names];
}

/**
 * Keeps database/SQLite modules out of the stateless worker bundle. The caller sends
 * its own LLM connection with every learn request, so the tenant-settings helpers (which read the
 * database) are never reached here: calling one throws instead of opening a database.
 * Gemini accounting stays in the app server, where the workspace and account are available.
 */
const stubDbModulesPlugin = {
  name: "stub-db-modules",
  setup(pluginBuild) {
    const stubs = new Map([
      ["@server/services/modelSelection", ["createConfiguredLlmService", "resolveLlmModel"]],
      ["better-sqlite3", []],
    ]);
    pluginBuild.onResolve(
      { filter: /^(?:@server\/services\/modelSelection|better-sqlite3)$/ },
      (args) => ({
        path: args.path,
        namespace: "worker-stub",
      }),
    );
    pluginBuild.onResolve({ filter: /repositories\/settings$/ }, (args) => ({
      path: args.path,
      namespace: "worker-stub",
      pluginData: { names: exportedNames(settingsRepo) },
    }));
    // The real accounting module is bundled so the worker can report usage; only its database
    // repository is stubbed (it has no account to record against and throws if called).
    pluginBuild.onResolve({ filter: /repositories\/gemini-usage$/ }, (args) => ({
      path: args.path,
      namespace: "worker-stub",
      pluginData: { names: exportedNames(geminiUsageRepo) },
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: "worker-stub" }, (args) => {
      const names = args.pluginData?.names ?? stubs.get(args.path) ?? [];
      return {
        contents: `
const unavailable = () => {
  throw new Error(${JSON.stringify(
    `Module "${args.path}" is not available in the stateless worker`,
  )});
};
${names.map((name) => `export const ${name} = unavailable;`).join("\n")}
export default unavailable;
`,
        loader: "js",
      };
    });
  },
};

/** Bundle a lean, database-free worker (careers-site crawler, apply browser) into one file. */
export async function buildStatelessWorker({ entry, outFile }) {
  const entryPoint = resolve(orchestratorDir, entry);
  const target = resolve(orchestratorDir, outFile);
  mkdirSync(dirname(target), { recursive: true });
  await build({
    entryPoints: [entryPoint],
    outfile: target,
    bundle: true,
    minify: true,
    platform: "node",
    format: "esm",
    target: "node22",
    tsconfig: resolve(orchestratorDir, "tsconfig.json"),
    // Packages with native parts, dynamic requires or large binaries stay on disk: the image
    // already has them installed next to the orchestrator.
    external: [
      "jsdom",
      "playwright",
      "playwright-core",
      "playwright-extra",
      "puppeteer-extra-plugin-stealth",
      "camoufox-js",
    ],
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
    plugins: [stubDbModulesPlugin],
    logLevel: "info",
  });
  const bundled = readFileSync(target, "utf8");
  for (const forbidden of ["better-sqlite3", "drizzle-orm"]) {
    if (bundled.includes(forbidden)) {
      throw new Error(`Unexpected database dependency "${forbidden}" in ${target}`);
    }
  }
}
