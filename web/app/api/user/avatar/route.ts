import { NextResponse } from "next/server";

import { prisma } from "@/lib/prisma";
import {
  avatarUploadRateLimiter,
  createRateLimitResponse,
} from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import {
  AVATAR_MAX_BYTES,
  AVATAR_MAX_UPLOAD_BODY_BYTES,
  buildUserAvatarUrl,
  validateAvatarBytes,
} from "@/lib/user-avatar";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function POST(request: Request) {
  const session = await getOptionalSession();
  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const rateLimit = avatarUploadRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (
      Number.isFinite(contentLength) &&
      contentLength > AVATAR_MAX_UPLOAD_BODY_BYTES
    ) {
      return NextResponse.json(
        { error: "IMAGE_TOO_LARGE", maxBytes: AVATAR_MAX_BYTES },
        { status: 413, headers: NO_STORE_HEADERS },
      );
    }
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json(
      { error: "INVALID_FORM_DATA" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const file = formData.get("file");
  if (!(file instanceof Blob)) {
    return NextResponse.json(
      { error: "MISSING_FILE" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  if (file.size === 0) {
    return NextResponse.json(
      { error: "EMPTY_FILE" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  if (file.size > AVATAR_MAX_BYTES) {
    return NextResponse.json(
      { error: "IMAGE_TOO_LARGE", maxBytes: AVATAR_MAX_BYTES },
      { status: 413, headers: NO_STORE_HEADERS },
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const validation = validateAvatarBytes(bytes);
  if (!validation.ok) {
    return NextResponse.json(
      {
        error: validation.code,
        ...(validation.code === "IMAGE_TOO_LARGE"
          ? { maxBytes: AVATAR_MAX_BYTES }
          : {}),
      },
      {
        status: validation.code === "IMAGE_TOO_LARGE" ? 413 : 400,
        headers: NO_STORE_HEADERS,
      },
    );
  }

  const avatarUrl = buildUserAvatarUrl(session.user.id, validation.sha256);

  await prisma.$transaction(async (tx) => {
    await tx.userAvatar.upsert({
      where: { userId: session.user.id },
      create: {
        userId: session.user.id,
        data: bytes,
        mimeType: validation.mimeType,
        sha256: validation.sha256,
        byteSize: validation.byteSize,
      },
      update: {
        data: bytes,
        mimeType: validation.mimeType,
        sha256: validation.sha256,
        byteSize: validation.byteSize,
      },
    });
    await tx.user.update({
      where: { id: session.user.id },
      data: { image: avatarUrl },
    });
  });

  return NextResponse.json({ image: avatarUrl }, { headers: NO_STORE_HEADERS });
}

export async function DELETE() {
  const session = await getOptionalSession();
  if (!session) {
    return NextResponse.json(
      { error: "UNAUTHORIZED" },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const rateLimit = avatarUploadRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  await prisma.$transaction(async (tx) => {
    await tx.userAvatar.deleteMany({
      where: { userId: session.user.id },
    });
    await tx.user.update({
      where: { id: session.user.id },
      data: { image: null },
    });
  });

  return NextResponse.json({ image: null }, { headers: NO_STORE_HEADERS });
}
