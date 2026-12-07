import { NextResponse } from "next/server";

import { prisma } from "./prisma";
import { getOptionalSession } from "./session";

function parseCsvSet(raw: string | undefined): Set<string> {
  if (!raw) {
    return new Set();
  }

  return new Set(
    raw
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function isEnvAdmin(
  user: { email?: string | null; username?: string | null },
  env: Record<string, string | undefined> = process.env,
): boolean {
  const emails = parseCsvSet(env.ADMIN_EMAILS);
  const usernames = parseCsvSet(env.ADMIN_USERNAMES);

  const email = user.email?.trim().toLowerCase();
  if (email && emails.has(email)) {
    return true;
  }

  const username = user.username?.trim().toLowerCase();
  if (username && usernames.has(username)) {
    return true;
  }

  return false;
}

export function isUserAdmin(
  user: {
    role?: string | null;
    email?: string | null;
    username?: string | null;
  },
  env: Record<string, string | undefined> = process.env,
): boolean {
  return user.role === "admin" || isEnvAdmin(user, env);
}

export async function isUserIdAdmin(
  user: {
    id: string;
    email?: string | null;
    username?: string | null;
  },
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (isEnvAdmin(user, env)) {
    return true;
  }

  try {
    if (!prisma?.user?.findUnique) {
      return false;
    }
    const record = await prisma.user.findUnique({
      where: { id: user.id },
      select: { role: true },
    });
    return record?.role === "admin";
  } catch {
    return false;
  }
}

export async function getAdminSession() {
  const session = await getOptionalSession();
  if (!session) {
    return null;
  }

  const admin = await isUserIdAdmin({
    id: session.user.id,
    email: session.user.email,
    username: session.user.username,
  });

  if (!admin) {
    return null;
  }

  return session;
}

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

export async function requireAdminApiSession(): Promise<
  | {
      ok: true;
      session: NonNullable<Awaited<ReturnType<typeof getOptionalSession>>>;
    }
  | { ok: false; response: NextResponse }
> {
  const session = await getOptionalSession();
  if (!session) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "UNAUTHORIZED" },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    };
  }

  const admin = await isUserIdAdmin({
    id: session.user.id,
    email: session.user.email,
    username: session.user.username,
  });

  if (!admin) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "FORBIDDEN" },
        { status: 403, headers: NO_STORE_HEADERS },
      ),
    };
  }

  return { ok: true, session };
}
