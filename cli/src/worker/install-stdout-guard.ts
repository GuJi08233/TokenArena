import { installWorkerStdoutGuard } from "./stdout-guard";

// Side-effect module imported first in `worker/index.ts` so ESM module
// evaluation installs stdout isolation BEFORE parser/logger modules evaluate.
if (!process.env.VITEST) {
  installWorkerStdoutGuard();
}
