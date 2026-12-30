# Email worker

Sends the campaigns and test emails created on the admin app's `/emails` page.
Postgres holds all state; RabbitMQ only wakes the worker up. It also checks the
database every minute, so a lost queue message only delays an email.

## Deploy on Railway

Before the first deploy, run the `Email*` scripts from `capital-gains/admins` in the
`postgres-schema-management` repository: `table/EmailCampaign.sql` first, then the
other three tables, then the nine functions.

Create a service from this repository. Leave the root directory unset, because
the worker also uses `lib/email`. Use one replica, turn off serverless/sleep, and
don't add a public domain.

| Variable | Value |
|---|---|
| `RAILWAY_DOCKERFILE_PATH` | `worker/Dockerfile` |
| `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` | `30` (lets the current email finish on redeploy) |
| `PG_HOST`, `PG_PORT`, `PG_USERNAME`, `PG_PASSWORD`, `PG_DEFAULT_DB` | same as the admin app |
| `RABBITMQ_URL` | same as the admin app |
| `AWS_REGION` | the SES region, e.g. `ap-south-1` |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | an IAM user allowed only `ses:SendEmail` |
| `UNSUBSCRIBE_URL` | the main app's page, `https://...`; marketing waits until this is set |
| `EMAIL_RATE_PER_SECOND` | optional, default `5`; keep it below the SES limit |
| `SES_CONFIGURATION_SET` | optional; needed if bounce events use a configuration set |

## What the main app must provide

**Unsubscribe page** at `UNSUBSCRIBE_URL`. Emails link to it with `?token=<uuid>`.
No login should be required.

- `GET`: show a page with an "Unsubscribe" button. Don't unsubscribe on `GET`,
  because email security scanners open links automatically.
- `POST`: run `SELECT public."UnsubscribeEmail"($1)` with the token from the query
  string and return 200. Mail apps send this request directly, so it must not
  need a CSRF token.
- Test emails use `token=test`. Treat any token that isn't a UUID as an invalid link.

**SES bounce webhook**, subscribed to an SNS topic for bounces and complaints.
Verify the SNS signature first, then for each affected address:

- permanent bounce: `SELECT public."SuppressEmail"($1, 'BOUNCED')`
- complaint: `SELECT public."SuppressEmail"($1, 'COMPLAINED')`

Ignore temporary bounces.

## Failures

- **Quota, credentials or unverified domain:** the campaign pauses, shows the
  reason on `/emails`, and retries every minute.
- **Address refused by SES:** that recipient is marked failed.
- **Timeout or crash mid-send:** that recipient is marked failed and never
  retried, because the email may already have been delivered.

## Run locally

`npm install`, then `npm test` or `npm run dev`. `dev` reads `../.env.local` and
**sends real emails** for anything queued in that database.
