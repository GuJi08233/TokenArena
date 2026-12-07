import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdminApiSession } from "@/lib/admin-auth";
import { resolveAndCacheModels } from "@/lib/pricing/jev-resolver";
import { prisma } from "@/lib/prisma";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

const syncSchema = z
  .object({
    forceUnmatched: z.boolean().optional(),
  })
  .optional();

export async function POST(request: Request) {
  const auth = await requireAdminApiSession();
  if (!auth.ok) {
    return auth.response;
  }

  let forceUnmatched = false;
  try {
    const text = await request.text();
    if (text.trim()) {
      const parsed = syncSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        return NextResponse.json(
          { error: "INVALID_PAYLOAD" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      forceUnmatched = Boolean(parsed.data?.forceUnmatched);
    }
  } catch {
    return NextResponse.json(
      { error: "INVALID_JSON" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const [bucketModels, sessionModels] = await Promise.all([
    prisma.usageBucket.findMany({
      distinct: ["model"],
      select: { model: true },
    }),
    prisma.usageSession.findMany({
      distinct: ["primaryModel"],
      select: { primaryModel: true },
    }),
  ]);

  const allModels = [
    ...bucketModels.map((row) => row.model),
    ...sessionModels.map((row) => row.primaryModel),
  ];

  const summary = await resolveAndCacheModels(allModels, { forceUnmatched });

  return NextResponse.json({ summary }, { headers: NO_STORE_HEADERS });
}
