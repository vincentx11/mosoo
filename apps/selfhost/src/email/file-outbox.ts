import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type EmailMessageWire = {
  from: string | { email: string; name?: string };
  to: string;
  subject: string;
  text: string;
};

/**
 * Write a single JSON file per message into `dir`, creating the directory if
 * needed. Returns the path of the file that was written.
 */
export async function writeOutboxMessage(dir: string, message: EmailMessageWire): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  const filename = `${ts}-${rand}.json`;
  const path = join(dir, filename);
  writeFileSync(path, JSON.stringify(message, null, 2), "utf-8");
  return path;
}
