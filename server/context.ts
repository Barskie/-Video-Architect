import path from "node:path";
import dotenv from "dotenv";
import { createGeminiPlanner, geminiConfigFromEnv } from "./gemini";
import { ArchitectService } from "./service";
import { BlueprintStore } from "./store";

/** Loads env (.env.local, then .env) and wires the shared service. */
export function createService(root = process.cwd()): ArchitectService {
  dotenv.config({ path: path.join(root, ".env.local"), quiet: true });
  dotenv.config({ path: path.join(root, ".env"), quiet: true });
  const dataDir = process.env.DATA_DIR === "memory" ? null : path.resolve(root, process.env.DATA_DIR || ".data/blueprints");
  const store = new BlueprintStore(dataDir, Number(process.env.MAX_BLUEPRINTS) || 500);
  return new ArchitectService(store, createGeminiPlanner(geminiConfigFromEnv()));
}
