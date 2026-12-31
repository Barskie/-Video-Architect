import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { JobQueue } from "./jobs";
import { clearBlankKeys, keysFile } from "./keys";
import { MediaStore } from "./media";
import { createPlanner } from "./openrouter";
import { ArchitectService } from "./service";
import { BlueprintStore } from "./store";

/**
 * Where data lives. In a git checkout: <repo>/.data. When installed some
 * other way (npx, global install): ~/.video-architect. VA_HOME overrides.
 */
export function dataHome(root: string): string {
  if (process.env.VA_HOME) return path.resolve(process.env.VA_HOME);
  return fs.existsSync(path.join(root, ".git")) ? path.join(root, ".data") : path.join(os.homedir(), ".video-architect");
}

/** Loads env (cwd, repo, then ~/.video-architect) and wires the shared service. */
export function createService(root = process.cwd()): ArchitectService {
  const home = dataHome(root);
  clearBlankKeys();
  for (const file of [
    path.join(process.cwd(), ".env.local"),
    path.join(process.cwd(), ".env"),
    path.join(root, ".env.local"),
    path.join(root, ".env"),
    path.join(home, ".env"),
    keysFile(), // where `setup` saves keys; read in every mode
  ]) {
    dotenv.config({ path: file, quiet: true });
  }
  const memory = process.env.DATA_DIR === "memory";
  const tmp = memory ? fs.mkdtempSync(path.join(os.tmpdir(), "video-architect-")) : null;
  const blueprintsDir = memory ? null : path.resolve(root, process.env.DATA_DIR || path.join(home, "blueprints"));
  const mediaDir = path.resolve(root, process.env.MEDIA_DIR || (tmp ? path.join(tmp, "media") : path.join(home, "media")));
  const rendersDir = path.resolve(root, process.env.RENDERS_DIR || (tmp ? path.join(tmp, "renders") : path.join(home, "renders")));
  const store = new BlueprintStore(blueprintsDir, Number(process.env.MAX_BLUEPRINTS) || 500);
  return new ArchitectService(store, createPlanner(), {
    media: new MediaStore(mediaDir),
    jobs: new JobQueue(rendersDir),
  });
}
