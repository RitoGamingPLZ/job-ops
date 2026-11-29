import { buildStatelessWorker } from "./build-stateless-worker.mjs";

await buildStatelessWorker({
  entry: "src/server/apply-worker.ts",
  outFile: "dist/apply-worker/apply-worker.mjs",
});
