import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

import type { EmailMessageWire } from "./file-outbox";

export type { EmailMessageWire } from "./file-outbox";

export type SmtpConfig = {
  host: string;
  port: number;
  useTls: boolean;
  username?: string;
  password?: string;
  // M11-1: connect (and post-connect inactivity) timeout in ms. Absent keeps the
  // pre-Task-12 unbounded behavior; the config schema defaults to 15_000 and the
  // email bridge always forwards it.
  timeoutMs?: number;
  // Opt-in: disable TLS certificate verification. Default is strict (the
  // right posture for authentication mail — AUTH LOGIN credentials over a
  // channel that accepts any certificate are MITM-stealable). Only enable
  // for private/self-signed providers where you accept the trust trade-off.
  tlsInsecure?: boolean;
};

// Arm node's socket inactivity timer: it covers connect (fires before 'connect'
// if the peer never accepts) and stays armed as an idle guard for the next read.
// destroy(error) makes the error surface through the socket's 'error' listeners —
// the connect-promise reject for phase 1, expectReply's onError for phase 2.
function armTimeout(socket: Socket | TLSSocket, timeoutMs: number | undefined): void {
  if (timeoutMs === undefined) return;
  socket.setTimeout(timeoutMs);
  socket.once("timeout", () => {
    socket.destroy(new Error(`SMTP timeout after ${timeoutMs}ms`));
  });
}

/**
 * In-repo SMTP client over node:net / node:tls.
 *
 * Sequence: greeting → EHLO selfhost → (STARTTLS + upgrade if useTls) →
 * AUTH LOGIN (base64 user/pass) when creds present → MAIL FROM → RCPT TO →
 * DATA (headers + body + ".") → QUIT.
 *
 * Strict reply loop: accepts 2xx/3xx (354 for DATA, 334 for AUTH prompts);
 * anything else throws Error with the server's reply line.
 */
export async function sendSmtpMessage(cfg: SmtpConfig, message: EmailMessageWire): Promise<void> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const sock = netConnect({ host: cfg.host, port: cfg.port }, () => resolve(sock));
    sock.on("error", reject);
    armTimeout(sock, cfg.timeoutMs);
  });

  try {
    await expectReply(socket, /^220/u, "greeting");

    await sendCommand(socket, `EHLO selfhost`);
    await expectMultilineReply(socket, /^250/u, "EHLO");

    if (cfg.useTls) {
      await sendCommand(socket, "STARTTLS");
      await expectReply(socket, /^220/u, "STARTTLS");
      // Upgrade the socket to TLS — reuse the existing TCP connection.
      const tlsSocket = await upgradeToTls(
        socket,
        cfg.host,
        cfg.tlsInsecure === true,
        cfg.timeoutMs,
      );
      // RFC 3207 §4.2: the client MUST re-issue EHLO after TLS is established.
      // The server's capability list (e.g. AUTH mechanisms) can change after
      // the upgrade, and many servers refuse to continue the conversation
      // until the post-TLS EHLO is received.
      await sendCommand(tlsSocket, `EHLO selfhost`);
      await expectMultilineReply(tlsSocket, /^250/u, "EHLO (post-STARTTLS)");
      await runConversationOverSocket(tlsSocket, cfg, message);
      return;
    }

    await runConversationOverSocket(socket, cfg, message);
  } finally {
    socket.destroy();
  }
}

async function runConversationOverSocket(
  socket: Socket | TLSSocket,
  cfg: SmtpConfig,
  message: EmailMessageWire,
): Promise<void> {
  if (cfg.username !== undefined && cfg.password !== undefined) {
    await sendCommand(socket, "AUTH LOGIN");
    await expectReply(socket, /^334/u, "AUTH LOGIN username prompt");
    await sendCommand(socket, Buffer.from(cfg.username).toString("base64"));
    await expectReply(socket, /^334/u, "AUTH LOGIN password prompt");
    await sendCommand(socket, Buffer.from(cfg.password).toString("base64"));
    await expectReply(socket, /^235/u, "AUTH LOGIN result");
  }

  const fromEmail = typeof message.from === "string" ? message.from : message.from.email;
  await sendCommand(socket, `MAIL FROM:<${fromEmail}>`);
  await expectReply(socket, /^250/u, "MAIL FROM");

  await sendCommand(socket, `RCPT TO:<${message.to}>`);
  await expectReply(socket, /^250/u, "RCPT TO");

  await sendCommand(socket, "DATA");
  await expectReply(socket, /^354/u, "DATA");

  const dataBody = buildDataBody(message);
  await sendDataBody(socket, dataBody);
  await expectReply(socket, /^250/u, "DATA body");

  await sendCommand(socket, "QUIT");
  await expectReply(socket, /^221/u, "QUIT");
}

function buildDataBody(message: EmailMessageWire): string {
  const fromHeader =
    typeof message.from === "string"
      ? message.from
      : message.from.name
        ? `"${message.from.name}" <${message.from.email}>`
        : message.from.email;

  const date = new Date().toUTCString();
  // RFC 5321 §4.5.2 dot-stuffing: any line in the message body that begins
  // with '.' must be escaped with an extra '.' so it isn't confused with the
  // end-of-data marker ("<CRLF>.<CRLF>"). We split on CRLF (preserving the
  // line shape), then prepend '.' to any line that already starts with one.
  const stuffedText = message.text
    .split(/\r\n/u)
    .map((line) => (line.startsWith(".") ? "." + line : line))
    .join("\r\n");
  return `Date: ${date}\r\nFrom: ${fromHeader}\r\nTo: ${message.to}\r\nSubject: ${message.subject}\r\n\r\n${stuffedText}\r\n.`;
}

async function upgradeToTls(
  socket: Socket,
  host: string,
  insecure: boolean,
  timeoutMs: number | undefined,
): Promise<TLSSocket> {
  if (insecure) {
    // Loud warning — opt-in escape hatch for self-signed / private CAs.
    // Default is strict; this path is only taken when the operator has set
    // email.tlsInsecure=true in the self-host config.
    console.warn(
      `[smtp] tlsInsecure=true — TLS certificate verification disabled for ${host}. ` +
        `AUTH credentials traverse this channel; only use for self-signed providers.`,
    );
  }
  return new Promise<TLSSocket>((resolve, reject) => {
    const tlsSocket = tlsConnect({
      socket,
      servername: host,
      // Default-verify is the secure posture. Only disable when the operator
      // has explicitly opted in via `tlsInsecure: true` in the SMTP config.
      rejectUnauthorized: !insecure,
    });
    tlsSocket.once("secureConnect", () => resolve(tlsSocket));
    tlsSocket.once("error", reject);
    armTimeout(tlsSocket, timeoutMs);
  });
}

function sendCommand(socket: Socket | TLSSocket, line: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const data = line + "\r\n";
    socket.write(data, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

async function sendDataBody(socket: Socket | TLSSocket, body: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.write(body + "\r\n", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function expectReply(socket: Socket | TLSSocket, pattern: RegExp, label: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const idx = buffer.indexOf("\r\n");
      if (idx === -1) return;
      const line = buffer.slice(0, idx);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      if (pattern.test(line)) {
        resolve(line);
      } else {
        reject(new Error(`SMTP ${label}: expected ${pattern}, got "${line}"`));
      }
    };
    const onError = (err: Error) => {
      socket.removeListener("data", onData);
      reject(err);
    };
    socket.on("data", onData);
    socket.once("error", onError);
  });
}

async function expectMultilineReply(
  socket: Socket | TLSSocket,
  pattern: RegExp,
  label: string,
): Promise<void> {
  // Multiline replies: lines of the form "250-..." continue; "250 ..." terminates.
  // We just read until we see a line matching `pattern` with a space after the code.
  await new Promise<void>((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf-8");
      const lines = buffer.split("\r\n");
      // Last element is either empty (after trailing \r\n) or incomplete data.
      const complete = lines.slice(0, -1);
      buffer = lines.at(-1) ?? "";
      for (const line of complete) {
        if (pattern.test(line) && line.length > 3 && line[3] === " ") {
          socket.removeListener("data", onData);
          socket.removeListener("error", onError);
          resolve();
          return;
        }
        if (/^[45]\d{2}/u.test(line)) {
          socket.removeListener("data", onData);
          socket.removeListener("error", onError);
          reject(new Error(`SMTP ${label}: server replied "${line}"`));
          return;
        }
      }
    };
    const onError = (err: Error) => {
      socket.removeListener("data", onData);
      reject(err);
    };
    socket.on("data", onData);
    socket.once("error", onError);
  });
}
