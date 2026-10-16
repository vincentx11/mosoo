import { describe, expect, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";

import { sendSmtpMessage, type EmailMessageWire } from "../src/email/smtp";

interface SmtpConversation {
  commands: string[];
  dataBody: string;
}

function createMockSmtpServer(): Promise<{
  server: Server;
  port: number;
  conversation: Promise<SmtpConversation>;
}> {
  return new Promise((resolve) => {
    const commands: string[] = [];
    let dataBody = "";
    let collectingData = false;
    let authState: "idle" | "awaiting-user" | "awaiting-pass" = "idle";

    const server = createServer((socket: Socket) => {
      socket.write("220 mock.smtp.server ESMTP\r\n");

      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf-8");
        const lines = buffer.split("\r\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (collectingData) {
            if (line === ".") {
              collectingData = false;
              socket.write("250 OK\r\n");
            } else {
              dataBody += line + "\r\n";
            }
            continue;
          }

          commands.push(line);

          if (authState === "awaiting-user") {
            authState = "awaiting-pass";
            socket.write("334 UGFzc3dvcmQ6\r\n"); // Password:
            continue;
          }
          if (authState === "awaiting-pass") {
            authState = "idle";
            socket.write("235 Authentication successful\r\n");
            continue;
          }

          if (line.startsWith("EHLO")) {
            socket.write("250-mock.smtp.server\r\n");
            socket.write("250 AUTH LOGIN\r\n");
          } else if (line === "STARTTLS") {
            socket.write("220 Ready to start TLS\r\n");
          } else if (line === "AUTH LOGIN") {
            authState = "awaiting-user";
            socket.write("334 VXNlcm5hbWU6\r\n"); // Username:
          } else if (line.startsWith("MAIL FROM:")) {
            socket.write("250 OK\r\n");
          } else if (line.startsWith("RCPT TO:")) {
            socket.write("250 OK\r\n");
          } else if (line === "DATA") {
            collectingData = true;
            dataBody = "";
            socket.write("354 Start mail input; end with <CRLF>.<CRLF>\r\n");
          } else if (line === "QUIT") {
            socket.write("221 Bye\r\n");
            socket.end();
          }
        }
      });
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address === "object") {
        const conversationPromise = new Promise<SmtpConversation>((res) => {
          server.on("close", () => {
            res({ commands, dataBody });
          });
        });
        resolve({ server, port: address.port, conversation: conversationPromise });
      }
    });
  });
}

describe("sendSmtpMessage", () => {
  test("sends a complete SMTP conversation without TLS or auth", async () => {
    const { server, port, conversation } = await createMockSmtpServer();

    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Sign in",
      text: "Your OTP is 123456",
    };

    await sendSmtpMessage({ host: "127.0.0.1", port, useTls: false }, message);

    server.close();
    const { commands, dataBody } = await conversation;

    // Assert command order
    expect(commands[0]).toMatch(/^EHLO /);
    const mailFromIdx = commands.findIndex((c) => c.startsWith("MAIL FROM:"));
    const rcptToIdx = commands.findIndex((c) => c.startsWith("RCPT TO:"));
    const dataIdx = commands.findIndex((c) => c === "DATA");
    const quitIdx = commands.findIndex((c) => c === "QUIT");

    expect(mailFromIdx).toBeGreaterThan(0);
    expect(rcptToIdx).toBeGreaterThan(mailFromIdx);
    expect(dataIdx).toBeGreaterThan(rcptToIdx);
    expect(quitIdx).toBeGreaterThan(dataIdx);

    // Assert DATA body contains expected headers
    expect(dataBody).toContain("From: mosoo@selfhost.local");
    expect(dataBody).toContain("Subject: Sign in");
    expect(dataBody).toContain("Your OTP is 123456");
  });

  test("sends AUTH LOGIN when credentials are provided", async () => {
    const { server, port, conversation } = await createMockSmtpServer();

    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      text: "Body",
    };

    await sendSmtpMessage(
      { host: "127.0.0.1", port, useTls: false, username: "user", password: "pass" },
      message,
    );

    server.close();
    const { commands } = await conversation;

    const authIdx = commands.findIndex((c) => c === "AUTH LOGIN");
    const mailFromIdx = commands.findIndex((c) => c.startsWith("MAIL FROM:"));

    expect(authIdx).toBeGreaterThan(0);
    expect(authIdx).toBeLessThan(mailFromIdx);

    // After AUTH LOGIN, expect two base64 responses
    const base64User = Buffer.from("user").toString("base64");
    const base64Pass = Buffer.from("pass").toString("base64");
    expect(commands).toContain(base64User);
    expect(commands).toContain(base64Pass);
  });

  test("renders display name in From header when present", async () => {
    const { server, port, conversation } = await createMockSmtpServer();

    const message: EmailMessageWire = {
      from: { email: "mosoo@selfhost.local", name: "Mosoo Team" },
      to: "user@example.com",
      subject: "Test",
      text: "Body",
    };

    await sendSmtpMessage({ host: "127.0.0.1", port, useTls: false }, message);

    server.close();
    const { commands, dataBody } = await conversation;

    // MAIL FROM uses only the email address
    const mailFrom = commands.find((c) => c.startsWith("MAIL FROM:"));
    expect(mailFrom).toBe("MAIL FROM:<mosoo@selfhost.local>");

    // DATA From header uses display form
    expect(dataBody).toContain('From: "Mosoo Team" <mosoo@selfhost.local>');
  });

  test("handles server replies split across TCP chunks", async () => {
    // This test pins the buffer-accumulator path in smtp.ts: the mock sends
    // the 220 greeting as two separate writes ("220 par" + "tial\r\n"), which
    // arrive as separate TCP chunks. The client must accumulate them into a
    // complete line before parsing.
    const commands: string[] = [];
    let dataBody = "";
    let collectingData = false;

    const server = await new Promise<ReturnType<typeof createServer>>((resolve) => {
      const srv = createServer((socket: Socket) => {
        // Split the greeting across two writes to test buffer accumulation.
        socket.write("220 par");
        setTimeout(() => socket.write("tial mock.smtp.server\r\n"), 10);

        let buffer = "";
        socket.on("data", (chunk) => {
          buffer += chunk.toString("utf-8");
          const lines = buffer.split("\r\n");
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (collectingData) {
              if (line === ".") {
                collectingData = false;
                socket.write("250 OK\r\n");
              } else {
                dataBody += line + "\r\n";
              }
              continue;
            }

            commands.push(line);

            if (line.startsWith("EHLO")) {
              // Split the EHLO response too, to test mid-conversation accumulation.
              socket.write("250-");
              setTimeout(() => {
                socket.write("mock.smtp.server\r\n");
                setTimeout(() => socket.write("250 AUTH LOGIN\r\n"), 5);
              }, 10);
            } else if (line.startsWith("MAIL FROM:")) {
              socket.write("250 OK\r\n");
            } else if (line.startsWith("RCPT TO:")) {
              socket.write("250 OK\r\n");
            } else if (line === "DATA") {
              collectingData = true;
              dataBody = "";
              socket.write("354 Start mail input; end with <CRLF>.<CRLF>\r\n");
            } else if (line === "QUIT") {
              socket.write("221 Bye\r\n");
              socket.end();
            }
          }
        });
      });

      srv.listen(0, "127.0.0.1", () => resolve(srv));
    });

    const address = server.address();
    if (!address || typeof address !== "object") throw new Error("failed to get port");
    const port = address.port;

    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      text: "Body",
    };

    await sendSmtpMessage({ host: "127.0.0.1", port, useTls: false }, message);

    server.close();

    // Wait for the server to fully close so we can inspect the conversation.
    await new Promise<void>((resolve) => server.once("close", () => resolve()));

    // Assert that the conversation completed successfully despite the chunked replies.
    expect(commands[0]).toMatch(/^EHLO /);
    const mailFromIdx = commands.findIndex((c) => c.startsWith("MAIL FROM:"));
    const rcptToIdx = commands.findIndex((c) => c.startsWith("RCPT TO:"));
    const dataIdx = commands.findIndex((c) => c === "DATA");
    const quitIdx = commands.findIndex((c) => c === "QUIT");

    expect(mailFromIdx).toBeGreaterThan(0);
    expect(rcptToIdx).toBeGreaterThan(mailFromIdx);
    expect(dataIdx).toBeGreaterThan(rcptToIdx);
    expect(quitIdx).toBeGreaterThan(dataIdx);

    expect(dataBody).toContain("From: mosoo@selfhost.local");
    expect(dataBody).toContain("Subject: Test");
    expect(dataBody).toContain("Body");
  });

  test("timeoutMs aborts a stalled connection (M11-1)", async () => {
    // A peer that accepts TCP but never sends the 220 greeting would hang the
    // greeting read forever without the timeout. The client must reject.
    const server = createServer(() => {
      // silent on purpose — no greeting, no replies
    });
    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address === "object") resolve(address.port);
      });
    });
    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      text: "Body",
    };
    const started = Date.now();
    await expect(
      sendSmtpMessage({ host: "127.0.0.1", port, useTls: false, timeoutMs: 60 }, message),
    ).rejects.toThrow(/timed out|timeout/iu);
    expect(Date.now() - started).toBeLessThan(5_000);
    server.close();
  });

  test("no timeoutMs keeps the pre-Task-12 shape (conversation completes)", async () => {
    const { server, port, conversation } = await createMockSmtpServer();
    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      text: "Body",
    };
    await sendSmtpMessage({ host: "127.0.0.1", port, useTls: false }, message);
    server.close();
    const { commands } = await conversation;
    expect(commands.some((c) => c === "QUIT")).toBe(true);
  });

  test("dot-stuffs lines that begin with '.' in the message body (RFC 5321 §4.5.2)", async () => {
    const { server, port, conversation } = await createMockSmtpServer();

    const message: EmailMessageWire = {
      from: "mosoo@selfhost.local",
      to: "user@example.com",
      subject: "Test",
      // Body contains three edge cases: a line starting with '.', a line
      // starting with '..', and a normal line.
      text: "normal line\r\n.dot line\r\n..double dot\r\nend",
    };

    await sendSmtpMessage({ host: "127.0.0.1", port, useTls: false }, message);

    server.close();
    const { dataBody } = await conversation;

    // 'dot line' was prefixed with a dot, 'double dot' with another.
    expect(dataBody).toContain("..dot line");
    expect(dataBody).toContain("...double dot");
    expect(dataBody).toContain("normal line");
    expect(dataBody).toContain("end");
  });
});

describe("SmtpConfig tlsInsecure parsing", () => {
  test("tlsInsecure is optional and propagates through the config schema", async () => {
    // We don't force a live TLS connection in the unit test — instead we
    // verify the config escape hatch parses and that the SmtpConfig type
    // carries the field. The runtime posture (rejectUnauthorized: true by
    // default, false only when tlsInsecure=true) is asserted by inspection
    // of smtp.ts:upgradeToTls; live interop is out of scope for Plan 1.
    const { parseSelfHostConfig } = await import("../src/config");
    const base = {
      stateDir: "/tmp/tls-test",
      internalToken: "aaaaaaaaaaaaaaaaaa",
      api: { publicOrigin: "http://127.0.0.1:9999" },
      sidecar: {},
      emailBridge: {},
      objectStorage: {
        endpoint: "http://127.0.0.1:9000",
        accessKeyId: "k",
        secretAccessKey: "s",
        buckets: {},
      },
      secrets: {
        betterAuthSecret: "aaaaaaaaaaaaaaaaaa",
        runtimeActionTokenSecret: "aaaaaaaaaaaaaaaaaa",
        vaultRootSecret: "aaaaaaaaaaaaaaaaaa",
      },
    };

    // Without tlsInsecure — parses, field is undefined.
    const cfgA = parseSelfHostConfig({
      ...base,
      email: { provider: "smtp", host: "smtp.example.com", port: 587, useTls: true },
    });
    expect(cfgA).not.toBeNull();
    expect(cfgA!.email.provider).toBe("smtp");
    if (cfgA!.email.provider === "smtp") {
      expect(cfgA!.email.tlsInsecure).toBeUndefined();
    }

    // With tlsInsecure: true — parses, field is true (opt-in escape hatch).
    const cfgB = parseSelfHostConfig({
      ...base,
      email: {
        provider: "smtp",
        host: "smtp.example.com",
        port: 587,
        useTls: true,
        tlsInsecure: true,
      },
    });
    expect(cfgB).not.toBeNull();
    if (cfgB!.email.provider === "smtp") {
      expect(cfgB!.email.tlsInsecure).toBe(true);
    }
  });
});
