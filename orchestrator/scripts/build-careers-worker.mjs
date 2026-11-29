import { buildStatelessWorker } from "./build-stateless-worker.mjs";

await buildStatelessWorker({
  entry: "src/server/careers-worker.ts",
  outFile: "dist/careers-worker/careers-worker.mjs",
});
