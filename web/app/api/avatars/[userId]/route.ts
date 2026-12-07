import { type NextRequest, NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";

const MAX_USER_ID_LENGTH = 128;

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;

  if (!userId || userId.length > MAX_USER_ID_LENGTH) {
    return new NextResponse(null, { status: 404 });
  }

  const avatar = await prisma.userAvatar.findUnique({
    where: { userId },
    select: {
      data: true,
      mimeType: true,
      sha256: true,
    },
  });

  if (!avatar) {
    return new NextResponse(null, { status: 404 });
  }

  const etag = `"${avatar.sha256}"`;
  const cacheControl = request.nextUrl.searchParams.has("v")
    ? "public, max-age=31536000, immutable"
    : "public, max-age=300";

  const headers = {
    "Content-Type": avatar.mimeType,
    "Content-Length": String(avatar.data.byteLength),
    ETag: etag,
    "Cache-Control": cacheControl,
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  };

  if (request.headers.get("if-none-match") === etag) {
    return new NextResponse(null, { status: 304, headers });
  }

  return new NextResponse(new Uint8Array(avatar.data), {
    status: 200,
    headers,
  });
}
