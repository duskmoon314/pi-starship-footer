/**
 * pi-starship-footer
 *
 * Starship-powered statusline for Pi coding agent.
 *
 * Exposed environment variables (empty values are UNSET, so starship hides them):
 * - PI_MODEL, PI_PROVIDER, PI_MODEL_FULL, PI_MODEL_NAME
 * - PI_THINKING (unset when thinking is off)
 * - PI_INPUT, PI_OUTPUT, PI_CACHE_READ, PI_CACHE_WRITE, PI_CACHE_HIT, PI_CACHE_HIT_RAW
 * - PI_TOKENS, PI_TOKENS_INPUT, PI_TOKENS_OUTPUT, PI_TOKENS_CACHE_READ, PI_TOKENS_CACHE_WRITE
 * - PI_CONTEXT, PI_CONTEXT_PCT, PI_CONTEXT_USED, PI_CONTEXT_TOTAL
 * - PI_COST, PI_COST_RAW
 * - PI_SESSION_ID, PI_SESSION_NAME, PI_SESSION_FILE, PI_SESSION_DIR
 * - PI_SESSION_TIME, PI_SESSION_TIME_MS
 * - PI_CWD
 * - PI_GIT_BRANCH (via footerData)
 *
 * @see https://github.com/duskmoon314/pi-starship-footer
 *
 * How it works:
 *
 * pi's footer `render(width)` must be synchronous, but spawning starship is
 * async. So render() always returns the last cached starship output (or a
 * placeholder until the first run completes), while starship runs in
 * the background, debounced, and requests a re-render when new output lands.
 *
 * If starship is not installed, the footer is left untouched (pi's default)
 * and a warning with install instructions is shown.
 *
 * Data reaches starship through environment variables: setEnvVars() writes
 * PI_* vars into process.env right before spawning, and the starship child
 * process inherits them. The starship config reads them via env_var modules.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { join } from "path";
import { existsSync } from "fs";

// ============================================================================
// Configuration
// ============================================================================

const CONFIG_FILE = "pi-starship-footer.toml";

// ============================================================================
// Helper Functions
// ============================================================================

function fmt(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${n}`;
}

/**
 * Set an env var, or DELETE it when the value is empty.
 * starship's env_var module renders for empty-string variables (only unset
 * variables are hidden), so empty values must be removed, not blanked.
 */
function setEnv(name: string, value: string | number | null | undefined): void {
  const v = value === null || value === undefined ? "" : String(value);
  if (v) {
    process.env[name] = v;
  } else {
    delete process.env[name];
  }
}

interface TokenStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

function calculateTokenStats(sessionManager: any): TokenStats {
  let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;

  for (const entry of sessionManager.getBranch()) {
    if (entry.type === "message" && entry.message.role === "assistant") {
      const msg = entry.message as AssistantMessage;
      input += msg.usage.input;
      output += msg.usage.output;
      cacheRead += msg.usage.cacheRead;
      cacheWrite += msg.usage.cacheWrite;
      cost += msg.usage.cost.total;
    }
  }

  return { input, output, cacheRead, cacheWrite, cost };
}

function getContextInfo(ctx: any): { used: number; total: number; pct: number } | null {
  try {
    const usage = ctx.getContextUsage();
    if (usage) {
      const used = usage.tokens || 0;
      const total = ctx.model?.contextWindow || 0;
      const pct = total > 0 ? Math.round((used / total) * 100) : 0;
      return { used, total, pct };
    }
  } catch {}
  return null;
}

function getCacheHitRate(stats: TokenStats): number | null {
  const total = stats.input + stats.cacheRead;
  if (total === 0) return null;
  return Math.round((stats.cacheRead / total) * 1000) / 10;
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);

  if (hours > 0) return `${hours}h${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m${seconds % 60}s`;
  return `${seconds}s`;
}

function getSessionStartTime(sessionManager: any): Date | null {
  try {
    const header = sessionManager.getHeader();
    if (header?.timestamp) {
      return new Date(header.timestamp);
    }
  } catch {}
  return null;
}

/** pi invalidates ctx after session replacement/reload; touching it throws. */
function isStaleCtxError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("stale");
}

// ============================================================================
// Config Resolution
// ============================================================================

function findConfig(cwd: string, extensionDir?: string): { path?: string; isDefault: boolean } {
  const projectConfig = join(cwd, ".pi", CONFIG_FILE);
  if (existsSync(projectConfig)) return { path: projectConfig, isDefault: false };

  const home = process.env.HOME || "/root";
  const globalConfig = join(home, ".pi", CONFIG_FILE);
  if (existsSync(globalConfig)) return { path: globalConfig, isDefault: false };

  if (extensionDir) {
    const extensionConfig = join(extensionDir, CONFIG_FILE);
    if (existsSync(extensionConfig)) return { path: extensionConfig, isDefault: false };
  }

  return { isDefault: true };
}

function getExtensionDir(): string | undefined {
  try {
    if (typeof __dirname !== "undefined" && __dirname !== ".") {
      return __dirname;
    }
  } catch {}
  return undefined;
}

// ============================================================================
// Starship Integration
// ============================================================================

async function isStarshipInstalled(pi: ExtensionAPI): Promise<boolean> {
  try {
    const { code } = await pi.exec("bash", ["-c", "command -v starship"], { timeout: 2000 });
    return code === 0;
  } catch {
    return false;
  }
}

async function runStarship(pi: ExtensionAPI, configPath: string, width?: number): Promise<string | null> {
  try {
    let cmd = `STARSHIP_CONFIG='${configPath}' STARSHIP_SHELL=sh starship prompt`;
    if (width && width > 0) cmd += ` -w ${width}`;
    const { stdout, code } = await pi.exec("bash", ["-c", cmd], { timeout: 3000 });
    if (code !== 0 || !stdout) return null;
    // Strip only trailing newlines — trim() would also eat fill padding
    // and intentional leading whitespace.
    return stdout.replace(/(\r?\n)+$/, "");
  } catch {
    return null;
  }
}

// ============================================================================
// Environment Variables
//
// process.env is the data bridge to starship: vars written here are inherited
// by the starship child process and consumed by env_var modules in the config.
// ============================================================================

function setEnvVars(ctx: any): void {
  const stats = calculateTokenStats(ctx.sessionManager);
  const contextInfo = getContextInfo(ctx);
  const cacheHitRate = getCacheHitRate(stats);

  // Model info
  setEnv("PI_MODEL", ctx.model?.id || "unknown");
  setEnv("PI_PROVIDER", ctx.model?.provider || "unknown");
  setEnv("PI_MODEL_FULL", ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown");
  setEnv("PI_MODEL_NAME", ctx.model?.name || ctx.model?.id || "unknown");
  // Unset when thinking is off so the module (and its brackets) disappears
  const thinking = ctx.thinkingLevel;
  setEnv("PI_THINKING", thinking && thinking !== "off" ? thinking : "");

  // Token stats - raw numbers, formatted
  setEnv("PI_TOKENS_INPUT", fmt(stats.input));
  setEnv("PI_TOKENS_OUTPUT", fmt(stats.output));
  setEnv("PI_TOKENS_CACHE_READ", fmt(stats.cacheRead));
  setEnv("PI_TOKENS_CACHE_WRITE", fmt(stats.cacheWrite));

  // Display-oriented vars (arrows/labels included by design)
  setEnv("PI_INPUT", `↑${fmt(stats.input)}`);
  setEnv("PI_OUTPUT", `↓${fmt(stats.output)}`);
  setEnv("PI_CACHE_READ", stats.cacheRead > 0 ? `CR ${fmt(stats.cacheRead)}` : "");
  setEnv("PI_CACHE_WRITE", stats.cacheWrite > 0 ? `CW ${fmt(stats.cacheWrite)}` : "");
  setEnv("PI_CACHE_HIT", cacheHitRate !== null ? `${cacheHitRate}%` : "");
  setEnv("PI_CACHE_HIT_RAW", cacheHitRate !== null ? cacheHitRate : "");

  // Combined tokens (legacy)
  let tokens = `↑${fmt(stats.input)} ↓${fmt(stats.output)}`;
  if (stats.cacheRead > 0) tokens += ` R${fmt(stats.cacheRead)}`;
  if (cacheHitRate !== null) tokens += ` CH${cacheHitRate}%`;
  setEnv("PI_TOKENS", tokens);

  // Context
  if (contextInfo) {
    setEnv("PI_CONTEXT", `${fmt(contextInfo.used)}/${fmt(contextInfo.total)} (${contextInfo.pct}%)`);
    setEnv("PI_CONTEXT_PCT", contextInfo.pct);
    setEnv("PI_CONTEXT_USED", contextInfo.used);
    setEnv("PI_CONTEXT_TOTAL", contextInfo.total);
  } else {
    setEnv("PI_CONTEXT", "");
    setEnv("PI_CONTEXT_PCT", "");
    setEnv("PI_CONTEXT_USED", "");
    setEnv("PI_CONTEXT_TOTAL", "");
  }

  // Cost
  setEnv("PI_COST", stats.cost > 0 ? `$${stats.cost.toFixed(4)}` : "");
  setEnv("PI_COST_RAW", stats.cost > 0 ? stats.cost : "");

  // Session info
  try {
    setEnv("PI_SESSION_ID", ctx.sessionManager.getSessionId());
    setEnv("PI_SESSION_NAME", ctx.sessionManager.getSessionName());
    setEnv("PI_SESSION_FILE", ctx.sessionManager.getSessionFile());
    setEnv("PI_SESSION_DIR", ctx.sessionManager.getSessionDir());
  } catch {}

  // Session duration
  const startTime = getSessionStartTime(ctx.sessionManager);
  if (startTime) {
    const durationMs = Date.now() - startTime.getTime();
    setEnv("PI_SESSION_TIME", formatDuration(durationMs));
    setEnv("PI_SESSION_TIME_MS", durationMs);
  } else {
    setEnv("PI_SESSION_TIME", "");
    setEnv("PI_SESSION_TIME_MS", "");
  }

  // CWD
  setEnv("PI_CWD", ctx.cwd);
}

// ============================================================================
// Extension Entry Point
// ============================================================================

export default async function (pi: ExtensionAPI) {
  const starshipAvailable = await isStarshipInstalled(pi);
  const extensionDir = getExtensionDir();

  let configPath: string | undefined;
  // Starship output cache. render() is sync and can only return what is
  // already here; performUpdate() refreshes it in the background.
  let cachedStarshipOutput: string | null = null;
  let cachedWidth = 0; // width the cached output was rendered for ($fill depends on it)
  let lastWidth = 80;
  let latestCtx: any = null; // refreshed by every event; stale ctx throws on access
  let requestRender: (() => void) | null = null; // captured from the footer factory
  let isUpdating = false;
  let updateQueued = false;
  let updateTimer: ReturnType<typeof setTimeout> | null = null;

  // Debounce: render() fires on every frame, so starship (a child process
  // spawn) is only run once things settle. At most one timer at a time.
  function scheduleUpdate(delay = 50): void {
    if (!starshipAvailable || !configPath || !latestCtx) return;
    if (updateTimer) return;
    updateTimer = setTimeout(() => {
      updateTimer = null;
      void performUpdate();
    }, delay);
  }

  // Runs starship with the current env vars and caches its output.
  // Serialized via isUpdating/updateQueued so a slow run can't be
  // overwritten by an older, later-finishing one.
  async function performUpdate(): Promise<void> {
    if (!starshipAvailable || !configPath || !latestCtx) return;
    if (isUpdating) {
      // Serialize: remember that data changed while a render was in flight
      updateQueued = true;
      return;
    }
    isUpdating = true;
    try {
      setEnvVars(latestCtx);
      const output = await runStarship(pi, configPath, lastWidth);
      if (output !== null) {
        cachedStarshipOutput = output;
        cachedWidth = lastWidth;
        requestRender?.();
      }
    } catch (err) {
      // Session was replaced while the update was in flight; the next
      // session_start event supplies a fresh ctx. Other errors: keep the
      // keep the last cached/placeholder output instead of crashing the TUI.
      if (isStaleCtxError(err)) latestCtx = null;
    } finally {
      isUpdating = false;
      if (updateQueued) {
        updateQueued = false;
        scheduleUpdate(0);
      }
    }
  }

  // Footer factory: pi calls this once per session to create the renderer.
  // footerData provides git info; the returned render() runs on every frame
  // and must be sync — it serves the cached starship output (a placeholder
  // until the first run completes) and kicks off a debounced background refresh.
  function createFooterRenderer(ctx: any) {
    return (tui: any, theme: any, footerData: any) => {
      const unsub = footerData.onBranchChange(() => tui.requestRender());
      // Lets performUpdate() trigger a repaint when fresh output lands
      requestRender = () => tui.requestRender();

      return {
        dispose() {
          requestRender = null;
          unsub();
        },
        invalidate() {},
        render(width: number): string[] {
          try {
            // Refresh env vars every frame: cheap, and keeps the values
            // inherited by the next starship spawn up to date.
            setEnvVars(ctx);
            // Git branch is only available through footerData, not ctx
            setEnv("PI_GIT_BRANCH", footerData.getGitBranch());
          } catch (err) {
            if (isStaleCtxError(err)) return [];
          }

          // pi footer has 1-char padding on each side
          const effectiveWidth = Math.max(1, width - 2);
          lastWidth = effectiveWidth;

          // Width changed → cached output has wrong $fill padding
          if (cachedStarshipOutput && cachedWidth !== effectiveWidth) {
            cachedStarshipOutput = null;
          }

          scheduleUpdate(50);

          if (cachedStarshipOutput) {
            return cachedStarshipOutput
              .split("\n")
              .filter((line) => line.length > 0)
              // pi crashes the TUI if a line exceeds the width — always truncate
              .map((line) => truncateToWidth(line, effectiveWidth));
          }

          // No cached output yet (first frames after startup): placeholder
          return [truncateToWidth(theme.fg("dim", "starship…"), effectiveWidth)];
        },
      };
    };
  }

  // Session start
  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;

    if (!starshipAvailable) {
      // Don't take over the footer; keep pi's default. The warning names the
      // install commands so the user (or the agent) can act on it directly.
      ctx.ui.notify(
        "pi-starship-footer: starship not installed, footer not replaced.\n" +
          "Install: curl -sS https://starship.rs/install.sh | sh\n" +
          "     or: brew install starship / cargo install starship",
        "warning",
      );
      return;
    }

    const result = findConfig(ctx.cwd, extensionDir);
    configPath = result.path;

    if (!configPath) {
      // Should not happen when installed as a package (bundled config ships
      // next to index.ts), but guard anyway.
      ctx.ui.notify(
        `pi-starship-footer: no ${CONFIG_FILE} found, footer not replaced`,
        "warning",
      );
      return;
    }

    ctx.ui.setFooter(createFooterRenderer(ctx));
    cachedStarshipOutput = null;
    scheduleUpdate(0);
  });

  // Refresh on state changes
  pi.on("model_select", async (_event, ctx) => {
    latestCtx = ctx;
    cachedStarshipOutput = null;
    scheduleUpdate(0);
  });

  pi.on("thinking_level_select", async (_event, ctx) => {
    latestCtx = ctx;
    cachedStarshipOutput = null;
    scheduleUpdate(0);
  });

  pi.on("turn_end", async (_event, ctx) => {
    latestCtx = ctx;
    scheduleUpdate(0);
  });

  // Commands
  pi.registerCommand("starship-footer", {
    description: "Show starship footer status",
    handler: async (_args, ctx) => {
      const lines = [
        `Starship: ${starshipAvailable ? "✓ installed" : "✗ not found"}`,
        `Config: ${configPath || "none"}`,
        "",
        "Search paths:",
        `  1. ${ctx.cwd}/.pi/${CONFIG_FILE} (project)`,
        `  2. ~/.pi/${CONFIG_FILE} (global)`,
        extensionDir ? `  3. ${extensionDir}/${CONFIG_FILE} (bundled)` : `  3. <extension>/${CONFIG_FILE} (bundled)`,
        "",
        "Environment variables:",
        "  PI_MODEL, PI_PROVIDER, PI_MODEL_FULL, PI_MODEL_NAME",
        "  PI_THINKING (unset when off)",
        "  PI_INPUT, PI_OUTPUT, PI_CACHE_READ, PI_CACHE_WRITE, PI_CACHE_HIT",
        "  PI_TOKENS, PI_TOKENS_INPUT/OUTPUT/CACHE_READ/CACHE_WRITE",
        "  PI_CONTEXT, PI_CONTEXT_PCT, PI_CONTEXT_USED, PI_CONTEXT_TOTAL",
        "  PI_COST, PI_COST_RAW",
        "  PI_SESSION_ID, PI_SESSION_NAME, PI_SESSION_FILE, PI_SESSION_DIR",
        "  PI_SESSION_TIME, PI_SESSION_TIME_MS",
        "  PI_CWD, PI_GIT_BRANCH",
      ].join("\n");

      ctx.ui.notify(lines, "info");
    },
  });

  pi.registerCommand("starship-footer-reload", {
    description: "Reload starship footer config",
    handler: async (_args, ctx) => {
      if (!starshipAvailable) {
        ctx.ui.notify("pi-starship-footer: starship not installed", "warning");
        return;
      }
      latestCtx = ctx;
      const result = findConfig(ctx.cwd, extensionDir);
      configPath = result.path;

      if (!configPath) {
        ctx.ui.notify(`pi-starship-footer: no ${CONFIG_FILE} found`, "warning");
        return;
      }

      cachedStarshipOutput = null;
      ctx.ui.setFooter(createFooterRenderer(ctx));
      scheduleUpdate(0);

      ctx.ui.notify("Starship footer reloaded", "info");
    },
  });
}
