import { logger } from "@infra/logger";
import { createExtractorWorkerApp } from "./extractor-worker-app";

const port = Number.parseInt(process.env.PORT ?? "", 10) || 3001;
const app = createExtractorWorkerApp();

app.listen(port, () => {
  logger.info("Extractor worker listening", { port });
});
