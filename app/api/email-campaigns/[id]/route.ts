import { NextRequest, NextResponse } from "next/server";
import { validate as isUuid } from "uuid";
import { requireAdmin, requireAdminUser } from "@/lib/auth/admin";
import { safeErrorMessage } from "@/lib/api/errors";
import { isVersion, parseCampaignInput } from "@/lib/email/campaign";
import { callFunction } from "@/utils/db";

// PUT: Update a draft. Body: { version, category, termsVersion?, subject, body }
export async function PUT(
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

    const { input, error } = parseCampaignInput(body);
    if (error !== null) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign", message: error },
        { status: 400 },
      );
    }

    const updated = await callFunction<{ Id: string }>({
      functionName: 'public."UpdateEmailCampaign"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [
        id, // p_id
        body.version, // p_version
        input.category, // p_category
        input.termsVersion, // p_terms_version
        input.subject, // p_subject
        input.body, // p_body
        admin.id, // p_admin_id
      ],
      orderBy: false,
    });
    if (updated.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Draft changed",
          message:
            "This draft was edited, sent or deleted by someone else. Close it and reload the page to see the latest version.",
        },
        { status: 409 },
      );
    }

    return NextResponse.json(
      { success: true, message: "Draft saved" },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error updating email campaign:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to save draft",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}

// DELETE: Delete a draft. Queued and sent campaigns are kept as a record.
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin();
  if (denied) return denied;

  try {
    const { id } = await params;
    if (!isUuid(id)) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign id" },
        { status: 400 },
      );
    }

    const deleted = await callFunction<{ Id: string }>({
      functionName: 'public."DeleteEmailCampaign"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [id], // p_id
      orderBy: false,
    });
    if (deleted.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "Draft not found",
          message: "Only existing drafts can be deleted.",
        },
        { status: 409 },
      );
    }

    return NextResponse.json(
      { success: true, message: "Draft deleted" },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error deleting email campaign:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to delete draft",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}
