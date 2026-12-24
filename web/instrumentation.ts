export async function register() {
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build"
  ) {
    const { startModerationWorker } = await import("./lib/moderation/worker");
    startModerationWorker();
  }
}
