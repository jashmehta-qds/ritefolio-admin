import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth/admin";
import { safeErrorMessage } from "@/lib/api/errors";
import { isEmailCategory } from "@/lib/email/campaign";
import { queryDB } from "@/utils/db";

// GET: Count the users who would receive a campaign of ?category=
export async function GET(request: NextRequest) {
  const denied = await requireAdmin();
  if (denied) return denied;

  try {
    const category = request.nextUrl.searchParams.get("category");
    if (!isEmailCategory(category)) {
      return NextResponse.json(
        { success: false, error: "Invalid category" },
        { status: 400 },
      );
    }

    const [row] = await queryDB<{ Count: number }>({
      query:
        'SELECT count(*)::INTEGER AS "Count" FROM public."FetchEmailAudience"($1)',
      dbName: process.env.PG_DEFAULT_DB,
      params: [category],
    });

    return NextResponse.json(
      { success: true, data: { count: row.Count } },
      { status: 200 },
    );
  } catch (error) {
    console.error("Error counting email audience:", error);
    return NextResponse.json(
      {
        success: false,
        error: "Failed to count recipients",
        message: safeErrorMessage(error),
      },
      { status: 500 },
    );
  }
}
