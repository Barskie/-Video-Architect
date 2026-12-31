import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { clearBlankKeys, savedKeyNames, writeKeys } from "../server/keys";

describe("keys file", () => {
  it("sets, replaces and removes keys, keeps other lines, owner-only", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "va-keys-")), "sub", ".env");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "# my settings\nPORT=4000\nGEMINI_API_KEY=old\n");
    writeKeys({ GEMINI_API_KEY: "new-value", FAL_KEY: "fal key with spaces" }, file);
    let text = fs.readFileSync(file, "utf8");
    expect(text).toContain("# my settings\nPORT=4000\nGEMINI_API_KEY=new-value\n");
    expect(text).toContain('FAL_KEY="fal key with spaces"');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect([...savedKeyNames(file)].sort()).toEqual(["FAL_KEY", "GEMINI_API_KEY", "PORT"]);
    writeKeys({ GEMINI_API_KEY: null }, file);
    text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain("GEMINI_API_KEY");
    expect(text).toContain("PORT=4000");
  });

  it("treats blank or unfilled plugin values as unset", () => {
    const env: NodeJS.ProcessEnv = {
      GEMINI_API_KEY: "",
      ANTHROPIC_API_KEY: "${user_config.anthropic_api_key}",
      OPENAI_API_KEY: "MY_OPENAI_API_KEY",
      FAL_KEY: "real",
      OTHER: "",
    };
    clearBlankKeys(env);
    expect(env).toEqual({ FAL_KEY: "real", OTHER: "" });
  });
});
