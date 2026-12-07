import { after, NextResponse } from "next/server";
import { synchronizeSocialAchievementsIfDue } from "@/lib/achievements/queries";
import { normalizeUsername } from "@/lib/auth-username";
import { assertJsonContentType, assertSameOriginRequest } from "@/lib/csrf";
import { parseJsonBody } from "@/lib/json-body";
import { prisma } from "@/lib/prisma";
import { createRateLimitResponse } from "@/lib/rate-limit";
import { getOptionalSession } from "@/lib/session";
import { followTagUpdateSchema } from "@/lib/social/contracts";
import { followMutationRateLimiter } from "@/lib/social/route-guards";

/**
 * Re-evaluate both sides' social achievements once the response is sent.
 *
 * Only a new follow reaches this: repeating a request used to replay the
 * other account's whole history every time, and a failed replay reported a
 * follow that had already been saved as failed. Social awards are issued once
 * each, so an unfollow cannot award anything and schedules nothing.
 */
function synchronizeSocialAchievements(
  followerId: string,
  followingId: string,
) {
  after(async () => {
    await synchronizeSocialAchievementsIfDue(followerId);
    await synchronizeSocialAchievementsIfDue(followingId);
  });
}

async function getTargetUser(username: string) {
  return prisma.user.findUnique({
    where: {
      username: normalizeUsername(username),
    },
    select: {
      id: true,
      usagePreference: {
        select: {
          publicProfileEnabled: true,
        },
      },
    },
  });
}

export async function POST(
  request: Request,
  context: RouteContext<"/api/social/follows/[username]">,
) {
  const csrfError = assertSameOriginRequest(request);
  if (csrfError) {
    return csrfError;
  }

  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const rateLimit = followMutationRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const { username } = await context.params;
  const targetUser = await getTargetUser(username);

  if (!targetUser) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  if (targetUser.id === session.user.id) {
    return NextResponse.json({ error: "INVALID_TARGET" }, { status: 400 });
  }

  // Answered like a missing user, so a follow attempt cannot reveal that a
  // private profile exists.
  if (!targetUser.usagePreference?.publicProfileEnabled) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  const created = await prisma.follow.createMany({
    data: [
      {
        followerId: session.user.id,
        followingId: targetUser.id,
      },
    ],
    skipDuplicates: true,
  });

  if (created.count > 0) {
    synchronizeSocialAchievements(session.user.id, targetUser.id);
  }

  return NextResponse.json({ success: true });
}

export async function DELETE(
  request: Request,
  context: RouteContext<"/api/social/follows/[username]">,
) {
  const csrfError = assertSameOriginRequest(request);
  if (csrfError) {
    return csrfError;
  }

  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const rateLimit = followMutationRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const { username } = await context.params;
  const targetUser = await getTargetUser(username);

  if (!targetUser) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  const deleted = await prisma.follow.deleteMany({
    where: {
      followerId: session.user.id,
      followingId: targetUser.id,
    },
  });

  // Match POST's privacy mask: unfollowing an existing follow still succeeds,
  // but probing a private profile you do not follow answers like a missing user.
  if (
    !targetUser.usagePreference?.publicProfileEnabled &&
    deleted.count === 0
  ) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}

export async function PATCH(
  request: Request,
  context: RouteContext<"/api/social/follows/[username]">,
) {
  const csrfError = assertSameOriginRequest(request);
  if (csrfError) {
    return csrfError;
  }

  const contentTypeError = assertJsonContentType(request);
  if (contentTypeError) {
    return contentTypeError;
  }

  const session = await getOptionalSession();

  if (!session) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const rateLimit = followMutationRateLimiter.check(session.user.id);
  if (!rateLimit.allowed) {
    return createRateLimitResponse(rateLimit);
  }

  const body = await parseJsonBody(request, followTagUpdateSchema);

  if (!body.success) {
    return body.response;
  }

  const { username } = await context.params;
  const targetUser = await getTargetUser(username);

  if (!targetUser) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  if (targetUser.id === session.user.id) {
    return NextResponse.json({ error: "INVALID_TARGET" }, { status: 400 });
  }

  const result = await prisma.follow.updateMany({
    where: {
      followerId: session.user.id,
      followingId: targetUser.id,
    },
    data: {
      tag: body.data.tag,
    },
  });

  if (result.count === 0) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  return NextResponse.json({
    success: true,
    tag: body.data.tag,
  });
}
