import { NextRequest, NextResponse } from "next/server";
import { validate as isUuid } from "uuid";
import { requireAdminUser } from "@/lib/auth/admin";
import { safeErrorMessage } from "@/lib/api/errors";
import { isVersion } from "@/lib/email/campaign";
import { EMAIL_QUEUE, isEmailSendingEnabled } from "@/lib/email/config";
import { callFunction } from "@/utils/db";
import { publishToQueue } from "@/utils/rabbitmq";

// POST: Snapshot the recipients and queue a draft for sending. Body: { version },
// the version the admin reviewed, so later edits can't be sent by mistake.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { user: admin, denied } = await requireAdminUser();
  if (denied) return denied;

  try {
    if (!isEmailSendingEnabled()) {
      return NextResponse.json(
        {
          success: false,
          error: "Sending is disabled",
          message: "Email sending isn't enabled yet.",
        },
        { status: 503 },
      );
    }

    const { id } = await params;
    const body = await request.json().catch(() => null);
    if (!isUuid(id) || !isVersion(body?.version)) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign id or version" },
        { status: 400 },
      );
    }

    const [queued] = await callFunction<{ RecipientCount: number }>({
      functionName: 'public."QueueEmailCampaign"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [id, body.version, admin.id], // p_id, p_version, p_admin_id
      orderBy: false,
    });
    if (!queued) {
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
    if (queued.RecipientCount === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "No recipients",
          message: "No users are eligible to receive this email.",
        },
        { status: 400 },
      );
    }

    try {
      await publishToQueue(EMAIL_QUEUE, { campaignId: id });
    } catch (queueError) {
      // The database is the source of truth: the worker must also poll for
      // QUEUED campaigns, so this one is delayed rather than lost.
      console.error("Failed to publish email campaign:", id, queueError);
    }

    return NextResponse.json(
      {
        success: true,
        data: { recipientCount: queued.RecipientCount },
        message: `Queued for ${queued.RecipientCount.toLocaleString("en-IN")} recipient${queued.RecipientCount === 1 ? "" : "s"}`,
      },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error queueing email campaign:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to queue campaign",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}
