require("./compileCache.cjs");
// Keep the desktop and its managed children independent of sandbox VPNs.
process.env.T3CODE_DISABLE_TAILSCALE ??= "1";
require("./main.cjs");
