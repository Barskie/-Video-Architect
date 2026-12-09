import path from "node:path";
import { fileURLToPath } from "node:url";
import { runStdioServer } from "./stdio";

await runStdioServer(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
