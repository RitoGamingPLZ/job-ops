import { logger } from "@infra/logger";
import { createApplyWorkerApp } from "./apply-worker-app";

const port = Number.parseInt(process.env.PORT ?? "", 10) || 3001;
const app = createApplyWorkerApp();

app.listen(port, () => {
  logger.info("Apply worker listening", { port });
});
