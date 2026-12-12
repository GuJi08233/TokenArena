// Static imports preserve exact registration order while letting tsup bundle
// all 47 parsers into a single lazy chunk loaded via `import("./services/register-parsers.js")`.
import "../parsers/claude-code.js";
import "../parsers/codex.js";
import "../parsers/crush.js";
import "../parsers/gsd.js";
import "../parsers/gemini-cli.js";
import "../parsers/hermes.js";
import "../parsers/mimocode.js";
import "../parsers/mcode.js";
import "../parsers/copilot-cli.js";
import "../parsers/oh-my-pi.js";
import "../parsers/opencode.js";
import "../parsers/openclaw.js";
import "../parsers/qwen-code.js";
import "../parsers/kimi-code.js";
import "../parsers/letcode.js";
import "../parsers/droid.js";
import "../parsers/pi-coding-agent.js";
import "../parsers/qwenpaw.js";
import "../parsers/cline.js";
import "../parsers/kiro.js";
import "../parsers/roo-code.js";
import "../parsers/snow.js";
import "../parsers/snow-app.js";
import "../parsers/cursor.js";
import "../parsers/zcode.js";
import "../parsers/qodercli.js";
import "../parsers/grok-build.js";
import "../parsers/atomcode.js";
import "../parsers/dsh.js";
import "../parsers/cherry-studio.js";
import "../parsers/muse.js";
import "../parsers/stepcode.js";
import "../parsers/qoder-cn.js";
import "../parsers/raft.js";
import "../parsers/cindy.js";
import "../parsers/workbuddy.js";
import "../parsers/workbuddy-ai.js";
import "../parsers/codebuddy.js";
import "../parsers/devin.js";
import "../parsers/alma.js";
import "../parsers/openmausbot.js";
import "../parsers/catpaw.js";
import "../parsers/liveagent.js";
import "../parsers/agy.js";
import "../parsers/claude-desktop.js";
import "../parsers/antigravity.js";
import "../parsers/mothx.js";

/**
 * Marker called after dynamically importing this module so callers have an
 * explicit, tree-shake-safe entry point guaranteeing all parsers are registered.
 */
export function ensureParsersRegistered(): void {
  // All built-in parsers register via top-level side effects above.
}
