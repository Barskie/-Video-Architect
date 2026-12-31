import path from "node:path";
import { fileURLToPath } from "node:url";
import { relaunchBehindProxy } from "./proxy";
import { runStdioServer } from "./stdio";

if (!relaunchBehindProxy()) await runStdioServer(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
