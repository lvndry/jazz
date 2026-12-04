import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  bridgeLog,
  CHAT_REF_KEY_FILE,
  chatRef,
  configureBridgeLog,
  errorFields,
  resetBridgeLog,
} from "./bridge-log";

const PHONE_JID = "33612345678@s.whatsapp.net";

describe("bridge log", () => {
  let dataDir: string;
  let lines: { level: string; line: string }[];

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jazz-bridge-log-"));
    lines = [];
  });

  afterEach(() => {
    resetBridgeLog();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const capture = (options: { dataDir?: string; level?: "debug" | "info" } = {}): void => {
    configureBridgeLog({
      bridge: "whatsapp",
      ...options,
      write: (level, line) => lines.push({ level, line }),
    });
  };

  test("a line names the conversation by its ref, never by the chat id", () => {
    capture({ dataDir });
    bridgeLog.forChat(PHONE_JID).info("run spawned", { runId: "abc" });

    expect(lines).toHaveLength(1);
    const output = lines.map((entry) => entry.line).join("\n");
    expect(output).not.toContain("33612345678");
    expect(JSON.parse(lines[0]?.line ?? "{}")).toMatchObject({
      level: "info",
      bridge: "whatsapp",
      msg: "run spawned",
      chat: chatRef(PHONE_JID),
      runId: "abc",
    });
  });

  test("refs survive a restart through the key in the data directory", () => {
    capture({ dataDir });
    const before = chatRef(PHONE_JID);
    resetBridgeLog();
    expect(chatRef(PHONE_JID)).not.toBe(before);

    capture({ dataDir });
    expect(chatRef(PHONE_JID)).toBe(before);
    expect(fs.statSync(path.join(dataDir, CHAT_REF_KEY_FILE)).mode & 0o777).toBe(0o600);
  });

  test("lines under the configured level are not written", () => {
    capture({ level: "info" });
    bridgeLog.debug("run event");
    bridgeLog.info("run exited");
    expect(lines.map((entry) => JSON.parse(entry.line).msg)).toEqual(["run exited"]);
  });

  test("an fs error loses the path, which can name a phone-number chat", () => {
    const failure = Object.assign(
      new Error(`EACCES: permission denied, open '/data/chats/wa_33612345678/logs/run.ndjson'`),
      { code: "EACCES", path: "/data/chats/wa_33612345678/logs/run.ndjson" },
    );
    const fields = errorFields(failure);
    expect(fields.code).toBe("EACCES");
    expect(fields.error).not.toContain("33612345678");
  });

  test("a Bot API token in an error message is redacted", () => {
    const fields = errorFields(
      new Error("fetch failed: https://api.telegram.org/bot123456:AAH-secret_token/sendMessage"),
    );
    expect(fields.error).not.toContain("AAH-secret_token");
  });
});
