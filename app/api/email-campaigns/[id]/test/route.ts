import { NextRequest, NextResponse } from "next/server";
import { validate as isUuid } from "uuid";
import { requireAdmin, requireAdminUser } from "@/lib/auth/admin";
import { safeErrorMessage } from "@/lib/api/errors";
import { isVersion } from "@/lib/email/campaign";
import { EMAIL_QUEUE } from "@/lib/email/config";
import { callFunction, queryDB } from "@/utils/db";
import { publishToQueue } from "@/utils/rabbitmq";

interface TestSendRow {
  Status: "PENDING" | "SENDING" | "SENT" | "FAILED";
  Error: string | null;
}

// POST: Ask the worker to email this draft to the signed-in admin only. Works
// while EMAIL_SENDING_ENABLED is off, to check the setup before going live.
// Body: { version }
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { user: admin, denied } = await requireAdminUser();
  if (denied) return denied;

  try {
    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!isUuid(id) || !isVersion(body?.version)) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign id or version" },
        { status: 400 },
      );
    }
    if (!admin.email) {
      return NextResponse.json(
        {
          success: false,
          error: "No email address",
          message: "Your admin account has no email address.",
        },
        { status: 400 },
      );
    }

    const name = admin.user_metadata?.full_name ?? admin.user_metadata?.name;
    const [test] = await callFunction<{ Id: string }>({
      functionName: 'public."CreateEmailTestSend"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [
        id, // p_campaign_id
        body.version, // p_version
        admin.email, // p_email
        typeof name === "string" ? name : null, // p_full_name
        admin.id, // p_admin_id
      ],
      orderBy: false,
    });
    if (!test) {
      return NextResponse.json(
        {
          success: false,
          error: "Draft changed",
          message:
            "This draft was edited, sent or deleted by someone else. Reload the page and review it again.",
        },
        { status: 409 },
      );
    }

    try {
      await publishToQueue(EMAIL_QUEUE, { testId: test.Id });
    } catch (queueError) {
      // The worker also polls the database, so the test is only delayed.
      console.error("Failed to publish test email:", test.Id, queueError);
    }

    return NextResponse.json(
      { success: true, data: { testId: test.Id, email: admin.email } },
      { status: 202 },
    );
  } catch (error) {
    console.error("Error creating test email:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to send test",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}

// GET: Check on a test email. Query: ?testId=
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin();
  if (denied) return denied;

  try {
    const { id } = await params;
    const testId = request.nextUrl.searchParams.get("testId");
    if (!isUuid(id) || !isUuid(testId)) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign or test id" },
        { status: 400 },
      );
    }

    const [test] = await queryDB<TestSendRow>({
      query:
        'SELECT "Status", "Error" FROM public."EmailTestSend" WHERE "Id" = $1 AND "CampaignId" = $2',
      dbName: process.env.PG_DEFAULT_DB,
      params: [testId, id],
    });
    if (!test) {
      return NextResponse.json(
        { success: false, error: "Test not found" },
        { status: 404 },
      );
    }

    return NextResponse.json(
      { success: true, data: { status: test.Status, error: test.Error } },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error fetching test email:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to check test",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}
