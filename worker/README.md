# Email worker

Sends the campaigns and test emails created on the admin app's `/emails` page.
Postgres holds all state; RabbitMQ only wakes the worker up. It also checks the
database every minute, so a lost queue message only delays an email.

## Deploy on Railway

Before the first deploy, run the `Email*` scripts from `capital-gains/admins` in the
`postgres-schema-management` repository: `table/EmailCampaign.sql` first, then the
other three `Email*` tables, `table/MarketingConsent.sql`, the nine `Email*` functions,
then `AddMarketingConsent`, `FetchMarketingConsent` and `SetMarketingConsent`. If you
already ran the `Email*` scripts, run `db/migrations/20261230_marketing_consent.sql` and
`20261231_notification_settings.sql` from this repository instead.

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
| `UNSUBSCRIBE_URL` | `https://www.ritefolio.in/unsubscribe` (keep the `www`: one-click unsubscribe must not hit a redirect); marketing waits until this is set |
| `EMAIL_RATE_PER_SECOND` | optional, default `5`; keep it below the SES limit |
| `SES_CONFIGURATION_SET` | optional; needed if bounce events use a configuration set |

## Main app (`stock-diary`)

**Unsubscribe page** at `UNSUBSCRIBE_URL`. Emails link to it with `?token=<uuid>`.
Test emails use `token=test`, which shows the "link isn't valid" message.

**SES bounce webhook** at `POST /ses-webhook` on the API. It blocks addresses that
bounce permanently or complain. To connect it:

1. In SNS, create a **Standard** topic in the same region as SES. Its access policy
   must let `ses.amazonaws.com` run `sns:Publish`.
2. On the API's Railway service, set `SES_SNS_TOPIC_ARN` to the topic's ARN and deploy.
3. In SNS, add an HTTPS subscription to `https://<api-domain>/ses-webhook`. Leave raw
   message delivery off. It should change to "Confirmed" by itself.
4. In SES, open the `no-reply@ritefolio.in` identity > Notifications > Feedback
   notifications, and choose the topic for both bounces and complaints. Do the same on
   `ritefolio.in`. SES uses the address's own settings over the domain's when both exist.
5. Send to `bounce@simulator.amazonses.com` from the SES console, with
   `no-reply@ritefolio.in` as the sender. The address should then appear in
   `public."EmailSuppression"`.

## Failures

- **Quota, credentials or unverified domain:** the campaign pauses, shows the
  reason on `/emails`, and retries every minute.
- **Address refused by SES:** that recipient is marked failed.
- **Timeout or crash mid-send:** that recipient is marked failed and never
  retried, because the email may already have been delivered.

## Run locally

`npm install`, then `npm test` or `npm run dev`. `dev` reads `../.env.local` and
**sends real emails** for anything queued in that database.
