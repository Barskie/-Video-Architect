#!/usr/bin/env node
// Entry point for `npx github:Barskie/-Video-Architect <command>` and global installs.
// Loads the TypeScript CLI through tsx so no build step is needed.
import { register } from "tsx/esm/api";

register();
await import("../server/cli.ts");
