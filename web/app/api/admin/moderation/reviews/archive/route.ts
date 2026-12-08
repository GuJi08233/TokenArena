import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { archiveModerationReviewsBatch } from "@/lib/moderation/review-archive";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const archiveBatchSchema = z
  .object({
    scope: z.enum(["resolved", "all"]).optional(),
    userId: z.string().trim().min(1).max(128).optional(),
  })
  .optional();

export async function POST(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let scope: "resolved" | "all" = "resolved";
  let userId: string | undefined;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed = archiveBatchSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        return NextResponse.json(
          { error: "INVALID_PAYLOAD", details: parsed.error.flatten() },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      scope = parsed.data?.scope ?? "resolved";
      userId = parsed.data?.userId;
    }
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const { archivedCount } = await archiveModerationReviewsBatch(
    scope,
    new Date(),
    userId ? { userId } : undefined,
  );
  return NextResponse.json({ archivedCount }, { headers: NO_STORE_HEADERS });
}
