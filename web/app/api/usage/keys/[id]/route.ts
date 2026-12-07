import { NextResponse } from "next/server";

import { parseJsonBody } from "@/lib/json-body";
import { getOptionalSession } from "@/lib/session";
import {
  deleteUsageApiKey,
  UsageApiKeyLimitError,
  updateUsageApiKey,
} from "@/lib/usage/api-keys";
import { usageKeyUpdateSchema } from "@/lib/usage/contracts";

async function getSessionUserId() {
  const session = await getOptionalSession();

  return session?.user.id ?? null;
}

export async function PATCH(
  request: Request,
  context: RouteContext<"/api/usage/keys/[id]">,
) {
  const userId = await getSessionUserId();

  if (!userId) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const body = await parseJsonBody(request, usageKeyUpdateSchema);

  if (!body.success) {
    return body.response;
  }

  const { id } = await context.params;
  try {
    const key = await updateUsageApiKey(userId, id, body.data);

    if (!key) {
      return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
    }

    return NextResponse.json({ key });
  } catch (error) {
    if (error instanceof UsageApiKeyLimitError) {
      return NextResponse.json(
        {
          error: "API_KEY_LIMIT_REACHED",
          maxActiveKeys: error.limit,
        },
        { status: 409 },
      );
    }

    throw error;
  }
}

export async function DELETE(
  _request: Request,
  context: RouteContext<"/api/usage/keys/[id]">,
) {
  const userId = await getSessionUserId();

  if (!userId) {
    return NextResponse.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const { id } = await context.params;
  const deleted = await deleteUsageApiKey(userId, id);

  if (!deleted) {
    return NextResponse.json({ error: "NOT_FOUND" }, { status: 404 });
  }

  return NextResponse.json({ success: true });
}
