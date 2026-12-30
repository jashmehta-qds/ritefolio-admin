import {
  EMAIL_CATEGORIES,
  type EmailCategory,
} from "../lib/email/campaign.ts";
import { renderCampaignEmail } from "../lib/email/render.ts";

// Postgres is the source of truth. RabbitMQ messages only wake the worker up,
// so a lost or repeated message can't lose or duplicate an email.

export interface OutgoingEmail {
  from: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl: string | null;
}

export interface SenderDeps {
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
  /** Returns the provider's message id. */
  sendEmail: (email: OutgoingEmail) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  /** Marketing emails wait until this is set. */
  unsubscribeUrl: string | null;
  ratePerSecond: number;
}

const BATCH_SIZE = 25;
const MAX_THROTTLE_RETRIES = 5;
const NOW = "EXTRACT(EPOCH FROM now())::INTEGER";
const NO_UNSUBSCRIBE_URL =
  "Marketing emails need UNSUBSCRIBE_URL to be set on the email worker.";

type FailureKind =
  | "throttled" // sending too fast: wait briefly and retry
  | "recipient" // this email was refused: mark it failed and move on
  | "unknown" // it may have been sent: never retry
  | "paused"; // account or setup problem: stop and try again later

export function classifyFailure(error: unknown): FailureKind {
  const e = (error ?? {}) as {
    name?: string;
    code?: string;
    message?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const message = e.message ?? "";

  if (/sending rate exceeded/i.test(message)) return "throttled";
  // SES reports an unverified sender (or a sandbox account) as MessageRejected,
  // which would otherwise fail every recipient in turn.
  if (/not verified/i.test(message)) return "paused";
  if (e.name === "MessageRejected" || e.name === "BadRequestException") {
    return "recipient";
  }
  if (e.$metadata?.httpStatusCode) return "paused"; // SES answered: not accepted
  if (
    /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN)$/.test(e.code ?? "") ||
    e.name === "CredentialsProviderError"
  ) {
    return "paused"; // never reached SES
  }
  return "unknown"; // e.g. a timeout after the request went out
}

function describe(error: unknown) {
  const e = (error ?? {}) as { name?: string; message?: string };
  return `${e.name ?? "Error"}: ${e.message ?? String(error)}`.slice(0, 500);
}

export function createSender(deps: SenderDeps) {
  const { query, sleep } = deps;
  let stopping = false;

  type Result =
    | { kind: "sent"; messageId: string }
    | { kind: Exclude<FailureKind, "throttled">; error: string };

  async function deliver(
    content: { Category: EmailCategory; Body: string },
    subject: string,
    to: { Email: string; FullName: string | null },
    token: string,
  ): Promise<Result> {
    let unsubscribeUrl: string | null = null;
    if (content.Category === "MARKETING") {
      if (!deps.unsubscribeUrl) {
        return { kind: "paused", error: NO_UNSUBSCRIBE_URL };
      }
      const url = new URL(deps.unsubscribeUrl);
      url.searchParams.set("token", token);
      unsubscribeUrl = url.toString();
    }

    const email: OutgoingEmail = {
      from: `Ritefolio <${EMAIL_CATEGORIES[content.Category].from}>`,
      to: to.Email,
      subject,
      unsubscribeUrl,
      ...renderCampaignEmail({
        category: content.Category,
        body: content.Body,
        recipientName: to.FullName,
        unsubscribeUrl,
      }),
    };

    for (let attempt = 1; ; attempt++) {
      try {
        return { kind: "sent", messageId: await deps.sendEmail(email) };
      } catch (error) {
        const kind = classifyFailure(error);
        if (kind === "throttled") {
          if (attempt < MAX_THROTTLE_RETRIES) {
            await sleep(1000 * attempt);
            continue;
          }
          return { kind: "paused", error: describe(error) };
        }
        return { kind, error: describe(error) };
      }
    }
  }

  // Losing this write after a successful send would misreport the recipient,
  // so ride out short database interruptions.
  async function record(sql: string, params: unknown[]) {
    for (let attempt = 1; ; attempt++) {
      try {
        await query(sql, params);
        return;
      } catch (error) {
        if (attempt === 5) throw error;
        await sleep(1000 * attempt);
      }
    }
  }

  const unknownText = (error: string) =>
    `May or may not have been delivered. ${error}`;

  /** Closes out rows left behind by a crash. */
  async function cleanUp() {
    // Not retried: the crash may have come after SES accepted the email.
    const interrupted = unknownText("The worker stopped while sending.");
    for (const table of ["EmailRecipient", "EmailTestSend"]) {
      await query(
        `UPDATE public."${table}"
            SET "Status" = 'FAILED', "Error" = $1, "UpdatedOn" = ${NOW}
          WHERE "Status" = 'SENDING' AND "UpdatedOn" < ${NOW} - 600`,
        [interrupted],
      );
    }
    // The admin stopped waiting long ago; a late test would only confuse.
    await query(
      `UPDATE public."EmailTestSend"
          SET "Status" = 'FAILED', "UpdatedOn" = ${NOW},
              "Error" = 'The email worker was not running.'
        WHERE "Status" = 'PENDING' AND "CreatedOn" < ${NOW} - 900`,
    );
  }

  async function sendTests() {
    while (!stopping) {
      const [test] = await query<{
        Id: string;
        Email: string;
        FullName: string | null;
        Category: EmailCategory;
        Subject: string;
        Body: string;
      }>(
        `UPDATE public."EmailTestSend"
            SET "Status" = 'SENDING', "UpdatedOn" = ${NOW}
          WHERE "Id" = (
            SELECT "Id" FROM public."EmailTestSend"
             WHERE "Status" = 'PENDING'
             ORDER BY "CreatedOn" LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING "Id", "Email", "FullName", "Category", "Subject", "Body"`,
      );
      if (!test) return;

      const result = await deliver(test, `[Test] ${test.Subject}`, test, "test");
      const error =
        result.kind === "sent"
          ? null
          : result.kind === "unknown"
            ? unknownText(result.error)
            : result.error;
      await record(
        `UPDATE public."EmailTestSend"
            SET "Status" = $2, "Error" = $3, "UpdatedOn" = ${NOW} WHERE "Id" = $1`,
        [test.Id, error === null ? "SENT" : "FAILED", error],
      );
      console.log(`Test ${test.Id}: ${error ?? "sent"}`);
    }
  }

  /** Sends up to BATCH_SIZE emails. "wait" means try this campaign later. */
  async function sendBatch(campaign: {
    Id: string;
    Category: EmailCategory;
    Subject: string;
    Body: string;
  }): Promise<"more" | "done" | "wait"> {
    // People may have unsubscribed or bounced since the campaign was queued.
    await query(
      `UPDATE public."EmailRecipient" r
          SET "Status" = 'SKIPPED', "UpdatedOn" = ${NOW},
              "Error" = 'Unsubscribed, bounced or complained'
        WHERE r."CampaignId" = $1 AND r."Status" = 'PENDING'
          AND EXISTS (
            SELECT 1 FROM public."EmailSuppression" s
             WHERE s."Email" = r."Email"
               AND (s."Reason" <> 'UNSUBSCRIBED' OR $2::TEXT = 'MARKETING'))`,
      [campaign.Id, campaign.Category],
    );

    for (let i = 0; i < BATCH_SIZE; i++) {
      if (stopping) return "wait";

      // Claiming the row first means two workers never send the same email,
      // which matters while Railway swaps an old deployment for a new one.
      const [recipient] = await query<{
        Id: string;
        Email: string;
        FullName: string | null;
        UnsubscribeToken: string;
      }>(
        `UPDATE public."EmailRecipient"
            SET "Status" = 'SENDING', "UpdatedOn" = ${NOW}
          WHERE "Id" = (
            SELECT "Id" FROM public."EmailRecipient"
             WHERE "CampaignId" = $1 AND "Status" = 'PENDING'
             ORDER BY "Id" LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING "Id", "Email", "FullName", "UnsubscribeToken"`,
        [campaign.Id],
      );
      if (!recipient) return finish(campaign.Id);

      const startedAt = Date.now();
      const result = await deliver(
        campaign,
        campaign.Subject,
        recipient,
        recipient.UnsubscribeToken,
      );

      if (result.kind === "paused") {
        await record(
          `UPDATE public."EmailRecipient"
              SET "Status" = 'PENDING', "UpdatedOn" = ${NOW} WHERE "Id" = $1`,
          [recipient.Id],
        );
        await setCampaignError(campaign.Id, result.error);
        console.error(`Campaign ${campaign.Id} paused: ${result.error}`);
        return "wait";
      }

      await record(
        `UPDATE public."EmailRecipient"
            SET "Status" = $2, "ProviderMessageId" = $3, "Error" = $4,
                "UpdatedOn" = ${NOW}
          WHERE "Id" = $1`,
        result.kind === "sent"
          ? [recipient.Id, "SENT", result.messageId, null]
          : [
              recipient.Id,
              "FAILED",
              null,
              result.kind === "unknown"
                ? unknownText(result.error)
                : result.error,
            ],
      );
      if (i === 0) await setCampaignError(campaign.Id, null);

      const wait = 1000 / deps.ratePerSecond - (Date.now() - startedAt);
      if (wait > 0) await sleep(wait);
    }
    return "more";
  }

  async function setCampaignError(id: string, error: string | null) {
    await query(
      `UPDATE public."EmailCampaign" SET "LastError" = $2
        WHERE "Id" = $1 AND "LastError" IS DISTINCT FROM $2::TEXT`,
      [id, error],
    );
  }

  async function finish(id: string): Promise<"done" | "wait"> {
    const finished = await query(
      `UPDATE public."EmailCampaign" c
          SET "CompletedOn" = ${NOW}, "LastError" = NULL,
              "Status" = CASE
                WHEN EXISTS (SELECT 1 FROM public."EmailRecipient" r
                              WHERE r."CampaignId" = c."Id" AND r."Status" = 'FAILED')
                 AND NOT EXISTS (SELECT 1 FROM public."EmailRecipient" r
                              WHERE r."CampaignId" = c."Id" AND r."Status" = 'SENT')
                THEN 'FAILED' ELSE 'SENT' END
        WHERE c."Id" = $1 AND c."Status" = 'SENDING'
          AND NOT EXISTS (SELECT 1 FROM public."EmailRecipient" r
                           WHERE r."CampaignId" = c."Id"
                             AND r."Status" IN ('PENDING', 'SENDING'))
        RETURNING c."Status"`,
      [id],
    );
    if (finished.length > 0) console.log(`Campaign ${id} finished`);
    // Otherwise another worker still has an email in flight.
    return finished.length > 0 ? "done" : "wait";
  }

  return {
    /** Stops after the email currently being sent. */
    stop() {
      stopping = true;
    },

    /** Sends everything that is due, then returns. */
    async run() {
      await cleanUp();
      // A held-up campaign must not block others that use a different sender.
      const waiting: string[] = [];

      while (!stopping) {
        await sendTests(); // between batches, so tests stay quick
        if (stopping) return;

        const [campaign] = await query<{
          Id: string;
          Category: EmailCategory;
          Subject: string;
          Body: string;
        }>(
          `UPDATE public."EmailCampaign" SET "Status" = 'SENDING'
            WHERE "Id" = (
              SELECT "Id" FROM public."EmailCampaign"
               WHERE "Status" IN ('QUEUED', 'SENDING')
                 AND NOT ("Id" = ANY($1::UUID[]))
               ORDER BY "QueuedOn", "Id" LIMIT 1)
              AND "Status" IN ('QUEUED', 'SENDING')
            RETURNING "Id", "Category", "Subject", "Body"`,
          [waiting],
        );
        if (!campaign) return;
        if ((await sendBatch(campaign)) === "wait") waiting.push(campaign.Id);
      }
    },
  };
}
