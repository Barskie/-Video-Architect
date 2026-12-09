import path from "node:path";
import { fileURLToPath } from "node:url";
import { startWebServer } from "./web";

await startWebServer(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
