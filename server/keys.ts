/**
 * The keys file: ~/.video-architect/.env (or $VA_HOME/.env). Every way of running
 * Video Architect (Claude Code and Codex plugins, Grok Bot, the CLI, the server)
 * reads it, so a key saved once works everywhere on that computer. `setup` writes
 * it with hidden input; values are never printed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const KEY_NAMES = [
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "PEXELS_API_KEY",
  "PIXABAY_API_KEY",
  "GIPHY_API_KEY",
  "FAL_KEY",
  "HF_API_KEY_ID",
  "HF_API_KEY_SECRET",
] as const;
export type KeyName = (typeof KEY_NAMES)[number];

export const KEY_INFO: Record<KeyName, string> = {
  GEMINI_API_KEY: "Gemini (aistudio.google.com): watches video, AI voice, plans scripts, Veo B-roll",
  ANTHROPIC_API_KEY: "Claude (platform.claude.com): plans scripts",
  OPENAI_API_KEY: "OpenAI (platform.openai.com): plans scripts",
  OPENROUTER_API_KEY: "OpenRouter (openrouter.ai): plans scripts with any model, image/video B-roll",
  PEXELS_API_KEY: "Pexels (free, pexels.com/api): finds real stock clips",
  PIXABAY_API_KEY: "Pixabay (free, pixabay.com/api/docs): finds real stock clips",
  GIPHY_API_KEY: "Giphy (free, developers.giphy.com): finds memes and reaction clips",
  FAL_KEY: "fal.ai: image/video B-roll models",
  HF_API_KEY_ID: "Higgsfield API key id: image/video B-roll models",
  HF_API_KEY_SECRET: "Higgsfield API key secret",
};

export function keysFile(): string {
  const home = process.env.VA_HOME ? path.resolve(process.env.VA_HOME) : path.join(os.homedir(), ".video-architect");
  return path.join(home, ".env");
}

/** A plugin config can hand the server an empty or unfilled value; treat it as unset so the keys file still loads. */
export function clearBlankKeys(env: NodeJS.ProcessEnv = process.env): void {
  for (const name of KEY_NAMES) {
    const v = env[name]?.trim();
    if (v !== undefined && (v === "" || /^\$\{.*\}$/.test(v) || /^MY_|^your[-_]/i.test(v))) delete env[name];
  }
}

function quote(value: string): string {
  return /^[\w./+=:@-]+$/.test(value) ? value : JSON.stringify(value);
}

/** Sets (or, with null, removes) keys in the keys file, keeping every other line. Owner-only permissions. */
export function writeKeys(updates: Partial<Record<string, string | null>>, file = keysFile()): void {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/) : [];
  const pending = new Map(Object.entries(updates));
  const out: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && pending.has(m[1])) {
      const v = pending.get(m[1]);
      pending.delete(m[1]);
      if (v) out.push(`${m[1]}=${quote(v)}`);
      continue;
    }
    out.push(line);
  }
  while (out.length && out[out.length - 1] === "") out.pop();
  for (const [k, v] of pending) if (v) out.push(`${k}=${quote(v)}`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, out.join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Which keys the keys file holds (names only). */
export function savedKeyNames(file = keysFile()): Set<string> {
  if (!fs.existsSync(file)) return new Set();
  const names = new Set<string>();
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && m[2].trim() && m[2].trim() !== '""') names.add(m[1]);
  }
  return names;
}

/** Reads a line from the terminal without echoing it. */
export function readHidden(prompt: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(prompt);
    let value = "";
    const wasRaw = input.isRaw;
    input.setRawMode?.(true);
    input.resume();
    input.setEncoding("utf8");
    const done = (err?: Error) => {
      input.setRawMode?.(wasRaw ?? false);
      input.pause();
      input.removeListener("data", onData);
      output.write("\n");
      if (err) reject(err);
      else resolve(value.trim());
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return done();
        if (ch === "\u0003") return done(new Error("Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    input.on("data", onData);
  });
}
