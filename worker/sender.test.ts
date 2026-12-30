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
    CREATE TABLE users (id UUID DEFAULT gen_random_uuid(), email TEXT, name TEXT,
      signed_up INT DEFAULT 10000, last_sign_in INT DEFAULT 10010);
    CREATE SCHEMA auth;
    CREATE VIEW auth.users AS
      SELECT id, to_timestamp(signed_up) AS created_at,
             to_timestamp(last_sign_in) AS last_sign_in_at FROM public.users;
    CREATE FUNCTION public."FetchUserSubscriptions"(TEXT, SMALLINT, TEXT, p_start INT, p_limit INT)
    RETURNS TABLE ("UserId" UUID, "Email" TEXT, "FullName" TEXT, "SignedUpOn" INT,
      "LastSignInOn" INT, "TotalCount" BIGINT) LANGUAGE sql
    AS $$ SELECT id, email, name, signed_up, last_sign_in, count(*) OVER () FROM users OFFSET p_start LIMIT p_limit $$;`);
  for (const file of [
    "20261228_email_campaigns",
    "20261229_email_worker",
    "20261230_marketing_consent",
    "20261231_notification_settings",
  ]) {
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
    TRUNCATE "EmailCampaign", "EmailRecipient", "EmailSuppression", "EmailTestSend",
      "MarketingConsent", users;
    INSERT INTO users (email, name) VALUES ('a@x.com', 'A'), ('b@x.com', 'B'), ('c@x.com', NULL);
    SELECT "AddMarketingConsent"(id, email, NULL, '{EMAIL}', 1, 'PROFILE_FORM') FROM users;`);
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

test("marketing goes only to people who opted in", async () => {
  await db.exec(`
    TRUNCATE "MarketingConsent", users;
    INSERT INTO users (email, signed_up, last_sign_in) VALUES
      ('none@x.com', 10000, 10010), ('phone-only@x.com', 10000, 10010),
      ('Yes@x.com', 10000, 10010), ('withdrawn@x.com', 10000, 10010),
      ('campaign@x.com', 10000, 10010), ('unopened@x.com', 10000, NULL),
      ('existing@x.com', 9000, 10010), ('later@x.com', 20000, 20010);
    INSERT INTO "MarketingConsent"
      ("UserId", "Email", "Mobile", "Channel", "Granted", "WordingVersion", "Source", "CreatedOn")
    SELECT CASE WHEN c.source = 'PROFILE_FORM' THEN u.id END,
           c.email, '9876543210', c.channel, c.granted, 1, c.source, 9999
      FROM (VALUES
        ('phone-only@x.com', 'PHONE', TRUE, 'PROFILE_FORM'),
        ('yes@x.com', 'EMAIL', TRUE, 'PROFILE_FORM'),
        ('withdrawn@x.com', 'EMAIL', TRUE, 'PROFILE_FORM'),
        ('campaign@x.com', 'EMAIL', TRUE, 'CAMPAIGN_FORM'),
        ('unopened@x.com', 'EMAIL', TRUE, 'CAMPAIGN_FORM'),
        ('existing@x.com', 'EMAIL', TRUE, 'CAMPAIGN_FORM'),
        ('later@x.com', 'EMAIL', TRUE, 'CAMPAIGN_FORM')
      ) c (email, channel, granted, source)
      JOIN users u ON lower(u.email) = c.email;
    INSERT INTO "MarketingConsent"
      ("UserId", "Email", "Channel", "Granted", "WordingVersion", "Source")
    SELECT id, email, 'EMAIL', FALSE, 1, 'PROFILE_FORM'
      FROM users WHERE email = 'withdrawn@x.com';`);
  const audience = (category: string) =>
    query<{ Email: string }>('SELECT * FROM "FetchEmailAudience"($1)', [category]);
  assert.deepEqual(
    (await audience("MARKETING")).map((r) => r.Email),
    ["campaign@x.com", "yes@x.com"],
  );
  assert.equal((await audience("SERVICE")).length, 8);
});

test("notification settings record changes and drive the audience", async () => {
  await db.exec('TRUNCATE "MarketingConsent"');
  const [{ id }] = await query<{ id: string }>(
    "SELECT id FROM users WHERE email = 'a@x.com'",
  );
  const set = (channels: string[], mobile: string | null = "9876543210") =>
    query('SELECT * FROM "SetMarketingConsent"($1, $2, $3, $4, 1)', [
      id, "A@x.com", mobile, channels,
    ]);
  const granted = async () =>
    (
      await query<{ Channel: string }>(
        'SELECT * FROM "FetchMarketingConsent"($1, $2) WHERE "Granted"',
        [id, "A@x.com"],
      )
    ).map((r) => r.Channel);
  const rows = async () =>
    (await query<{ n: number }>('SELECT count(*)::INT n FROM "MarketingConsent"'))[0].n;
  const audience = async () =>
    (
      await query<{ Email: string }>(`SELECT * FROM "FetchEmailAudience"('MARKETING')`)
    ).map((r) => r.Email);

  assert.deepEqual(await granted(), []);
  assert.deepEqual(await set(["EMAIL", "SMS"]), []);
  assert.deepEqual(await granted(), ["EMAIL", "SMS"]);
  assert.deepEqual(await audience(), ["a@x.com"]);

  assert.deepEqual(await set(["EMAIL", "SMS"]), []); // unchanged: nothing recorded
  assert.equal(await rows(), 2);

  // A new number stops the old one.
  assert.deepEqual(await set(["EMAIL", "SMS"], "9000000000"), [
    { StoppedChannel: "SMS", StoppedMobile: "9876543210" },
  ]);
  assert.deepEqual(await set(["EMAIL"], null), [
    { StoppedChannel: "SMS", StoppedMobile: "9000000000" },
  ]);
  assert.equal(await rows(), 4);

  // Withdrawing also reaches a campaign that is already queued.
  const id1 = await queued("MARKETING");
  await set([], null);
  await makeSender().run();
  assert.equal(sent.length, 0);
  assert.deepEqual(await status(id1), ["SENT", 0, 0, 1]);

  // Opting back in works, and so does the link in the next email.
  await set(["EMAIL"], null);
  await queued("MARKETING");
  await makeSender().run();
  assert.deepEqual(sent.map((e) => e.to), ["a@x.com"]);
  const token = new URL(sent[0].unsubscribeUrl!).searchParams.get("token");
  const before = await rows();
  await query('SELECT "UnsubscribeEmail"($1)', [token]);
  await query('SELECT "UnsubscribeEmail"($1)', [token]);
  assert.equal(await rows(), before + 1);
  assert.deepEqual(await granted(), []);
  const add = (userId: string | null, source: string) =>
    query(`SELECT "AddMarketingConsent"($1, 'a@x.com', NULL, '{EMAIL}', 1, $2)`, [
      userId, source,
    ]);
  await add(null, "CAMPAIGN_FORM"); // anyone could have typed the address
  assert.deepEqual(await audience(), []);
  await add(id, "PROFILE_FORM");
  assert.deepEqual(await audience(), ["a@x.com"]);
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
        `SELECT * FROM "FetchMarketingConsent"('${ADMIN}', 'a@x.com')`,
        `SELECT * FROM "SetMarketingConsent"('${ADMIN}', 'a@x.com', NULL, '{}', 1)`,
      ]) {
        await assert.rejects(query(sql), /permission denied/);
      }
    } finally {
      await db.exec("RESET ROLE");
    }
  }
});
