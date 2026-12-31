/**
 * Cloud sandboxes (Claude Code on the web, Codex cloud, many company networks)
 * only reach the internet through HTTPS_PROXY. Node's fetch ignores that unless it
 * was started with NODE_USE_ENV_PROXY=1, so start once more with it set.
 */
import { spawn } from "node:child_process";

const proxyUrl = () => process.env.HTTPS_PROXY || process.env.https_proxy;

/** Node 22.21+, 24.5+ and later can take the proxy from the environment. */
export function canUseEnvProxy(version = process.versions.node): boolean {
  const [major, minor] = version.split(".").map(Number);
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
}

/** True when web requests go through a proxy, which then also does the name lookups. */
export function usingProxy(): boolean {
  return Boolean(proxyUrl()) && process.env.NODE_USE_ENV_PROXY === "1" && canUseEnvProxy();
}

/** Returns true when a second process took over; the caller should stop there. */
export function relaunchBehindProxy(): boolean {
  if (!proxyUrl() || process.env.NODE_USE_ENV_PROXY !== undefined || !canUseEnvProxy()) return false;
  const child = spawn(process.execPath, ["--disable-warning=UNDICI-EHPA", ...process.execArgv, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.on("error", (err) => {
    process.stderr.write(`Could not restart with the proxy: ${err.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  return true;
}
