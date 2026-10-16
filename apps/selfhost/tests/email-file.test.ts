import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { writeOutboxMessage, type EmailMessageWire } from "../src/email/file-outbox";

const outboxDir = join(mkdtempSync(join(tmpdir(), "mosoo-email-file-")), "outbox");

afterAll(() => {
  if (existsSync(outboxDir)) rmSync(outboxDir, { recursive: true, force: true });
});

describe("writeOutboxMessage", () => {
  test("creates the directory if it does not exist", async () => {
    expect(existsSync(outboxDir)).toBe(false);
    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      text: "Hello",
    };
    const path = await writeOutboxMessage(outboxDir, message);
    expect(existsSync(outboxDir)).toBe(true);
    expect(path.startsWith(outboxDir)).toBe(true);
  });

  test("writes a JSON file parseable back to the exact message", async () => {
    const message: EmailMessageWire = {
      from: { email: "mosoo@selfhost.local", name: "Mosoo" },
      to: "user@example.com",
      subject: "Sign in",
      text: "Your OTP is 123456",
    };
    const path = await writeOutboxMessage(outboxDir, message);
    expect(existsSync(path)).toBe(true);

    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw) as EmailMessageWire;
    expect(parsed).toEqual(message);
  });

  test("creates a unique file per message", async () => {
    const msg1: EmailMessageWire = {
      from: "a@example.com",
      to: "b@example.com",
      subject: "One",
      text: "First",
    };
    const msg2: EmailMessageWire = {
      from: "a@example.com",
      to: "c@example.com",
      subject: "Two",
      text: "Second",
    };
    const path1 = await writeOutboxMessage(outboxDir, msg1);
    const path2 = await writeOutboxMessage(outboxDir, msg2);
    expect(path1).not.toBe(path2);

    const files = readdirSync(outboxDir);
    expect(files.length).toBeGreaterThanOrEqual(2);
  });
});
