import path from "node:path";
import { fileURLToPath } from "node:url";
import { relaunchBehindProxy } from "./proxy";
import { startWebServer } from "./web";

if (!relaunchBehindProxy()) await startWebServer(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
