// Static imports preserve exact registration order while letting tsup bundle
// all 45 parsers into a single lazy chunk loaded via `import("./parsers/register-all.js")`.
import "./claude-code.js";
import "./codex.js";
import "./gsd.js";
import "./gemini-cli.js";
import "./hermes.js";
import "./mimocode.js";
import "./mcode.js";
import "./copilot-cli.js";
import "./oh-my-pi.js";
import "./opencode.js";
import "./openclaw.js";
import "./qwen-code.js";
import "./kimi-code.js";
import "./letcode.js";
import "./droid.js";
import "./pi-coding-agent.js";
import "./qwenpaw.js";
import "./cline.js";
import "./kiro.js";
import "./roo-code.js";
import "./snow.js";
import "./snow-app.js";
import "./cursor.js";
import "./zcode.js";
import "./qodercli.js";
import "./grok-build.js";
import "./atomcode.js";
import "./dsh.js";
import "./cherry-studio.js";
import "./muse.js";
import "./stepcode.js";
import "./qoder-cn.js";
import "./raft.js";
import "./cindy.js";
import "./workbuddy.js";
import "./workbuddy-ai.js";
import "./codebuddy.js";
import "./devin.js";
import "./alma.js";
import "./openmausbot.js";
import "./catpaw.js";
import "./liveagent.js";
import "./agy.js";
import "./claude-desktop.js";
import "./antigravity.js";

/**
 * Marker called after dynamically importing this module so callers have an
 * explicit, tree-shake-safe entry point guaranteeing all parsers are registered.
 */
export function ensureParsersRegistered(): void {
  // All built-in parsers register via top-level side effects above.
}
