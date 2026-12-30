import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, requireAdminUser } from "@/lib/auth/admin";
import { safeErrorMessage, clampLimit, parsePage } from "@/lib/api/errors";
import { type EmailCampaign, parseCampaignInput } from "@/lib/email/campaign";
import { isEmailSendingEnabled } from "@/lib/email/config";
import { callFunction } from "@/utils/db";

// BIGINT comes back from pg as a string
type EmailCampaignRow = EmailCampaign & { TotalCount: string };

// GET: Fetch campaigns, newest first, using FetchEmailCampaigns function
export async function GET(request: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;

  try {
    const searchParams = request.nextUrl.searchParams;
    const page = parsePage(searchParams.get("page"));
    const limit = clampLimit(searchParams.get("limit"), 20, 100);

    const rows = await callFunction<EmailCampaignRow>({
      functionName: 'public."FetchEmailCampaigns"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [(page - 1) * limit, limit], // p_row_start, p_row_limit
      orderBy: false, // ordered by creation date inside the function
    });

    const total = rows.length > 0 ? Number(rows[0].TotalCount) : 0;
    const data = rows.map(({ TotalCount: _totalCount, ...row }) => row);

    return NextResponse.json(
      {
        success: true,
        data,
        sendingEnabled: isEmailSendingEnabled(),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error fetching email campaigns:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to fetch email campaigns",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}

// POST: Create a draft. Body: { category, termsVersion?, subject, body }
export async function POST(request: NextRequest) {
  const { user: admin, denied } = await requireAdminUser();
  if (denied) return denied;

  try {
    const { input, error } = parseCampaignInput(
      await request.json().catch(() => null),
    );
    if (error !== null) {
      return NextResponse.json(
        { success: false, error: "Invalid campaign", message: error },
        { status: 400 },
      );
    }

    const [created] = await callFunction<{ Id: string }>({
      functionName: 'public."CreateEmailCampaign"',
      dbName: process.env.PG_DEFAULT_DB,
      params: [
        input.category, // p_category
        input.termsVersion, // p_terms_version
        input.subject, // p_subject
        input.body, // p_body
        admin.id, // p_admin_id
      ],
      orderBy: false,
    });

    return NextResponse.json(
      { success: true, data: created, message: "Draft saved" },
      { status: 201 },
    );
  } catch (error) {
    console.error("Error creating email campaign:", error);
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
