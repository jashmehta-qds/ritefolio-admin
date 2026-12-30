import { setTimeout as sleep } from "node:timers/promises";
import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import amqp from "amqplib";
import pg from "pg";
import { EMAIL_QUEUE } from "../lib/email/config.ts";
import { createSender, type OutgoingEmail } from "./sender.ts";

const POLL_MS = 60_000;

const REQUIRED = [
  "PG_HOST",
  "PG_PORT",
  "PG_USERNAME",
  "PG_PASSWORD",
  "RABBITMQ_URL",
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
];
const missing = REQUIRED.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

const ratePerSecond = Number(process.env.EMAIL_RATE_PER_SECOND || 5);
if (!(ratePerSecond > 0)) {
  console.error("EMAIL_RATE_PER_SECOND must be a positive number");
  process.exit(1);
}

const unsubscribeUrl = process.env.UNSUBSCRIBE_URL || null;
if (unsubscribeUrl && !/^https:\/\//.test(unsubscribeUrl)) {
  console.error("UNSUBSCRIBE_URL must start with https://");
  process.exit(1);
}
if (!unsubscribeUrl) {
  console.warn("UNSUBSCRIBE_URL is not set: marketing emails will wait");
}

const pool = new pg.Pool({
  host: process.env.PG_HOST,
  port: Number(process.env.PG_PORT),
  user: process.env.PG_USERNAME,
  password: process.env.PG_PASSWORD,
  database: process.env.PG_DEFAULT_DB || "postgres",
  max: 2,
  connectionTimeoutMillis: 10_000,
});
// Without a listener, a dropped idle connection would crash the process.
pool.on("error", (error) => console.error("Postgres error:", error.message));

const ses = new SESv2Client({
  region: process.env.AWS_REGION,
  // The SDK would also retry timeouts, which could send an email twice.
  maxAttempts: 1,
  requestHandler: {
    connectionTimeout: 5_000,
    requestTimeout: 20_000,
    throwOnRequestTimeout: true,
  },
});

async function sendEmail(email: OutgoingEmail) {
  const content = (Data: string) => ({ Data, Charset: "UTF-8" });
  const result = await ses.send(
    new SendEmailCommand({
      FromEmailAddress: email.from,
      Destination: { ToAddresses: [email.to] },
      ConfigurationSetName: process.env.SES_CONFIGURATION_SET || undefined,
      Content: {
        Simple: {
          Subject: content(email.subject),
          Body: { Html: content(email.html), Text: content(email.text) },
          // Gives mail apps a one-click unsubscribe button (RFC 8058)
          Headers: email.unsubscribeUrl
            ? [
                { Name: "List-Unsubscribe", Value: `<${email.unsubscribeUrl}>` },
                {
                  Name: "List-Unsubscribe-Post",
                  Value: "List-Unsubscribe=One-Click",
                },
              ]
            : undefined,
        },
      },
    }),
  );
  return result.MessageId ?? "";
}

const sender = createSender({
  query: async (sql, params) => (await pool.query(sql, params)).rows,
  sendEmail,
  sleep: (ms) => sleep(ms),
  unsubscribeUrl,
  ratePerSecond,
});

let wake: () => void = () => {};
let isWakePending = false;
function wakeUp() {
  isWakePending = true;
  wake();
}

let connection: Awaited<ReturnType<typeof amqp.connect>> | null = null;
let isConnecting = false;
async function connectQueue() {
  if (connection || isConnecting) return;
  isConnecting = true;
  try {
    const conn = await amqp.connect(process.env.RABBITMQ_URL!, {
      timeout: 10_000,
    });
    conn.on("error", (error) => console.error("RabbitMQ:", error.message));
    conn.on("close", () => {
      connection = null; // reconnects on the next poll
    });
    connection = conn;

    const channel = await conn.createChannel();
    channel.on("error", (error) => console.error("RabbitMQ:", error.message));
    channel.on("close", () => void conn.close().catch(() => {}));
    await channel.assertQueue(EMAIL_QUEUE, { durable: true });
    // The message is only a wake-up call, so it is acknowledged right away.
    await channel.consume(EMAIL_QUEUE, wakeUp, { noAck: true });
    console.log("Listening for email campaigns");
  } catch (error) {
    // Polling still picks everything up while RabbitMQ is unreachable.
    console.error("RabbitMQ unavailable:", (error as Error).message);
    await connection?.close().catch(() => {});
    connection = null;
  } finally {
    isConnecting = false;
  }
}

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    console.log("Stopping after the current email");
    stopping = true;
    sender.stop();
    wakeUp();
  });
}

while (!stopping) {
  void connectQueue();
  isWakePending = false;
  try {
    await sender.run();
  } catch (error) {
    console.error("Email run failed:", (error as Error).message);
  }
  if (!isWakePending && !stopping) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, POLL_MS);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

await pool.end();
process.exit(0);
