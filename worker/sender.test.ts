import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { createSender, type OutgoingEmail, type SenderDeps } from "./sender.ts";

// Runs the real migrations in an in-memory Postgres. SES is faked.
const ADMIN = "11111111-1111-4111-8111-111111111111";
const db = new PGlite();
const query = async <T>(sql: string, params?: unknown[]) =>
  (await db.query<T>(sql, params)).rows;

let sent: OutgoingEmail[] = [];
let onSend: (email: OutgoingEmail) => void | Promise<void> = () => {};

const makeSender = (overrides: Partial<SenderDeps> = {}) =>
  createSender({
    query,
    sendEmail: async (email) => {
      await onSend(email);
      sent.push(email);
      return `id-${sent.length}`;
    },
    sleep: async () => {},
    unsubscribeUrl: "https://ritefolio.in/unsubscribe",
    ratePerSecond: 1000,
    ...overrides,
  });

const fail = (name: string, message: string, httpStatusCode?: number) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode } });

async function draft(category = "SERVICE") {
  const [{ Id }] = await query<{ Id: string }>(
    'SELECT * FROM "CreateEmailCampaign"($1, $2, $3, $4, $5)',
    [category, category === "TERMS" ? "1" : null, "Hello", "Hi {{name}}", ADMIN],
  );
  return Id;
}
async function queued(category?: string) {
  const id = await draft(category);
  await query('SELECT * FROM "QueueEmailCampaign"($1, 1, $2)', [id, ADMIN]);
  return id;
}
async function status(id: string) {
  const rows = await query<Record<string, unknown>>(
    'SELECT * FROM "FetchEmailCampaigns"(0, 100)',
  );
  const c = rows.find((row) => row.Id === id)!;
  return [c.Status, c.SentCount, c.FailedCount, c.SkippedCount];
}
const lastError = async (id: string) =>
  (
    await query<{ e: string | null }>(
      'SELECT "LastError" e FROM "EmailCampaign" WHERE "Id" = $1',
      [id],
    )
  )[0].e;

before(async () => {
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE api_user;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated;
    CREATE TABLE users (id UUID DEFAULT gen_random_uuid(), email TEXT, name TEXT);
    CREATE FUNCTION public."FetchUserSubscriptions"(TEXT, SMALLINT, TEXT, p_start INT, p_limit INT)
    RETURNS TABLE ("UserId" UUID, "Email" TEXT, "FullName" TEXT, "TotalCount" BIGINT) LANGUAGE sql
    AS $$ SELECT id, email, name, count(*) OVER () FROM users OFFSET p_start LIMIT p_limit $$;`);
  for (const file of ["20261228_email_campaigns", "20261229_email_worker"]) {
    await db.exec(
      readFileSync(
        new URL(`../db/migrations/${file}.sql`, import.meta.url),
        "utf8",
      ),
    );
  }
});
after(() => db.close());

beforeEach(async () => {
  sent = [];
  onSend = () => {};
  await db.exec(`
    TRUNCATE "EmailCampaign", "EmailRecipient", "EmailSuppression", "EmailTestSend", users;
    INSERT INTO users (email, name) VALUES ('a@x.com', 'A'), ('b@x.com', 'B'), ('c@x.com', NULL);`);
});

test("sends one personalised email per user and finishes", async () => {
  const id = await queued();
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 3, 0, 0]);
  assert.deepEqual(sent.map((e) => e.to), ["a@x.com", "b@x.com", "c@x.com"]);
  assert.match(sent[0].text, /^Hi A\n/);
  assert.match(sent[2].text, /^Hi there\n/);
  assert.equal(sent[0].from, "Ritefolio <no-reply@ritefolio.in>");
  assert.equal(sent[0].unsubscribeUrl, null);
  await makeSender().run();
  assert.equal(sent.length, 3);
});

test("sends more than one batch", async () => {
  await db.exec(
    `INSERT INTO users (email) SELECT 'u' || i || '@x.com' FROM generate_series(1, 60) i`,
  );
  const id = await queued();
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 63, 0, 0]);
  assert.equal(new Set(sent.map((e) => e.to)).size, 63);
});

test("two workers never send the same email", async () => {
  const id = await queued();
  onSend = () => new Promise((resolve) => setTimeout(resolve, 5));
  await Promise.all([makeSender().run(), makeSender().run()]);
  await makeSender().run();
  assert.equal(sent.length, 3);
  assert.deepEqual(await status(id), ["SENT", 3, 0, 0]);
});

test("unsubscribe link works, and late opt-outs are skipped", async () => {
  const id = await queued("MARKETING");
  onSend = async (email) => {
    if (email.to !== "a@x.com") return;
    const token = new URL(email.unsubscribeUrl!).searchParams.get("token");
    const rows = await query<{ ok: boolean }>(
      'SELECT "UnsubscribeEmail"($1) ok',
      [token],
    );
    assert.equal(rows[0].ok, true);
  };
  await query(`SELECT "SuppressEmail"(' B@x.com ', 'COMPLAINED')`);
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 2, 0, 1]);

  sent = [];
  onSend = () => {};
  await queued("MARKETING");
  await makeSender().run();
  await queued("TERMS");
  await makeSender().run();
  assert.deepEqual(
    sent.map((e) => [e.to, Boolean(e.unsubscribeUrl)]),
    [["c@x.com", true], ["a@x.com", false], ["c@x.com", false]],
  );
  const [row] = await query<{ ok: boolean }>(
    'SELECT "UnsubscribeEmail"($1) ok',
    [ADMIN],
  );
  assert.equal(row.ok, false);
});

test("a refused recipient doesn't stop the others", async () => {
  const id = await queued();
  onSend = (e) => {
    if (e.to === "a@x.com") throw fail("BadRequestException", "bad address", 400);
  };
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 2, 1, 0]);
});

test("account problems pause without failing anyone, then resume", async () => {
  const id = await queued();
  for (const error of [
    fail("MessageRejected", "Email address is not verified.", 400),
    fail("TooManyRequestsException", "Daily message quota exceeded", 429),
    fail("UnrecognizedClientException", "invalid token", 403),
  ]) {
    onSend = () => {
      throw error;
    };
    await makeSender().run();
    assert.deepEqual(await status(id), ["SENDING", 0, 0, 0]);
    assert.ok((await lastError(id))?.includes(error.message));
  }
  onSend = () => {};
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 3, 0, 0]);
  assert.equal(await lastError(id), null);
});

test("brief throttling is retried", async () => {
  const id = await queued();
  let calls = 0;
  onSend = () => {
    if (++calls < 3) {
      throw fail("ThrottlingException", "Maximum sending rate exceeded.", 400);
    }
  };
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 3, 0, 0]);
});

test("a timeout is not retried, since the email may have gone out", async () => {
  const id = await queued();
  let calls = 0;
  onSend = (e) => {
    if (e.to !== "a@x.com") return;
    calls++;
    throw fail("TimeoutError", "timed out");
  };
  await makeSender().run();
  await makeSender().run();
  assert.equal(calls, 1);
  assert.deepEqual(await status(id), ["SENT", 2, 1, 0]);
});

test("marketing waits for UNSUBSCRIBE_URL without blocking service emails", async () => {
  const marketing = await queued("MARKETING");
  const service = await queued("SERVICE");
  await makeSender({ unsubscribeUrl: null }).run();
  assert.deepEqual(await status(marketing), ["SENDING", 0, 0, 0]);
  assert.match((await lastError(marketing))!, /UNSUBSCRIBE_URL/);
  assert.deepEqual(await status(service), ["SENT", 3, 0, 0]);
});

test("stops mid-campaign and resumes where it left off", async () => {
  const id = await queued();
  const first = makeSender();
  onSend = () => first.stop();
  await first.run();
  assert.deepEqual(await status(id), ["SENDING", 1, 0, 0]);
  onSend = () => {};
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 3, 0, 0]);
  assert.equal(new Set(sent.map((e) => e.to)).size, 3);
});

test("an email interrupted by a crash is marked failed, not resent", async () => {
  const id = await queued();
  await db.exec(`UPDATE "EmailRecipient" SET "Status" = 'SENDING', "UpdatedOn" = 1
                  WHERE "Email" = 'a@x.com'`);
  await makeSender().run();
  assert.deepEqual(await status(id), ["SENT", 2, 1, 0]);
});

test("test emails go only to the admin and leave the draft alone", async () => {
  const id = await draft("MARKETING");
  const create = (version: number) =>
    query<{ Id: string }>('SELECT * FROM "CreateEmailTestSend"($1, $2, $3, $4, $5)', [
      id, version, "admin@x.com", "Me", ADMIN,
    ]);
  assert.equal((await create(99)).length, 0);
  await create(1);
  await makeSender().run();
  assert.deepEqual(sent.map((e) => [e.to, e.subject]), [["admin@x.com", "[Test] Hello"]]);
  assert.deepEqual(await status(id), ["DRAFT", 0, 0, 0]);

  onSend = () => {
    throw fail("MessageRejected", "Email address is not verified.", 400);
  };
  const [{ Id }] = await create(1);
  await makeSender().run();
  const [row] = await query<Record<string, string>>(
    'SELECT "Status", "Error" FROM "EmailTestSend" WHERE "Id" = $1',
    [Id],
  );
  assert.equal(row.Status, "FAILED");
  assert.match(row.Error, /not verified/);

  onSend = () => {};
  sent = [];
  await create(1);
  await db.exec(`UPDATE "EmailTestSend" SET "CreatedOn" = 1 WHERE "Status" = 'PENDING'`);
  await makeSender().run();
  assert.equal(sent.length, 0);
  // Drafts that were tested can still be deleted
  assert.equal((await query('SELECT * FROM "DeleteEmailCampaign"($1)', [id])).length, 1);
});

test("browser-facing roles have no access", async () => {
  for (const role of ["anon", "authenticated"]) {
    await db.exec(`SET ROLE ${role}`);
    try {
      for (const sql of [
        'SELECT * FROM "EmailTestSend"',
        'SELECT * FROM "FetchEmailCampaigns"(0, 1)',
        `SELECT "UnsubscribeEmail"('${ADMIN}')`,
        `SELECT "SuppressEmail"('a@x.com', 'BOUNCED')`,
      ]) {
        await assert.rejects(query(sql), /permission denied/);
      }
    } finally {
      await db.exec("RESET ROLE");
    }
  }
});
