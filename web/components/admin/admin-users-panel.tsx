"use client";

import { LayoutDashboard, RefreshCw, Search } from "lucide-react";
import { useTranslations } from "next-intl";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { buildAdminUserUsageHref } from "@/components/usage/filter-query";
import { Link } from "@/i18n/navigation";

type AdminUserRow = {
  id: string;
  name: string;
  username: string;
  email: string;
  role: "user" | "admin";
  isEnvAdmin: boolean;
  createdAt: string;
  activeExclusionsCount: number;
  activeWholeAccountExclusionId: string | null;
  recentReviewCount: number;
};

type AdminUsersPanelProps = {
  currentUserId: string;
};

const PAGE_SIZE = 50;

export function AdminUsersPanel({ currentUserId }: AdminUsersPanelProps) {
  const t = useTranslations("admin");
  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const loadUsers = useCallback(
    async (query: string, pageOffset: number) => {
      setLoading(true);
      setFeedback(null);
      try {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (pageOffset > 0) {
          params.set("offset", String(pageOffset));
        }
        if (query.trim()) {
          params.set("q", query.trim());
        }
        const response = await fetch(`/api/admin/users?${params.toString()}`, {
          cache: "no-store",
        });
        if (!response.ok) {
          setFeedback({ type: "error", message: t("common.loadFailed") });
          return;
        }
        const body = (await response.json()) as {
          users?: AdminUserRow[];
          total?: number;
          hasMore?: boolean;
        };
        const loaded = body.users ?? [];
        setUsers(loaded);
        setTotal(
          typeof body.total === "number"
            ? body.total
            : pageOffset + loaded.length,
        );
        setHasMore(Boolean(body.hasMore));
      } catch {
        setFeedback({ type: "error", message: t("common.loadFailed") });
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void loadUsers(activeQuery, offset);
  }, [activeQuery, loadUsers, offset]);

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setOffset(0);
    setActiveQuery(searchInput.trim());
  }

  async function patchUser(
    userId: string,
    payload: {
      role?: "user" | "admin";
      leaderboardExcluded?: boolean;
    },
  ) {
    setBusyUserId(userId);
    setFeedback(null);
    try {
      const response = await fetch(`/api/admin/users/${userId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const body = (await response.json()) as {
        user?: AdminUserRow;
        error?: string;
      };

      if (!response.ok || !body.user) {
        const message =
          body.error === "CANNOT_DEMOTE_SELF"
            ? t("users.cannotDemoteSelf")
            : body.error || t("users.updateFailed");
        setFeedback({ type: "error", message });
        return;
      }

      setUsers((prev) =>
        prev.map((row) =>
          row.id === userId ? (body.user as AdminUserRow) : row,
        ),
      );
      setFeedback({ type: "success", message: t("users.updateSuccess") });
    } catch {
      setFeedback({ type: "error", message: t("users.updateFailed") });
    } finally {
      setBusyUserId(null);
    }
  }

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-foreground">
            {t("users.title")}
          </h2>
          <p className="text-sm text-muted-foreground">
            {t("users.description")}
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void loadUsers(activeQuery, offset)}
          disabled={loading}
          className="gap-1.5"
        >
          <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          {t("common.refresh")}
        </Button>
      </div>

      <form onSubmit={handleSearchSubmit} className="flex flex-wrap gap-2">
        <div className="relative min-w-60 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchInput}
            onChange={(event) => setSearchInput(event.target.value)}
            placeholder={t("users.searchPlaceholder")}
            className="pl-9"
          />
        </div>
        <Button type="submit" variant="secondary" size="sm">
          {t("users.searchButton")}
        </Button>
      </form>

      {feedback ? (
        <Alert variant={feedback.type === "error" ? "destructive" : "default"}>
          <AlertDescription>{feedback.message}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardContent className="min-w-0 p-0">
          {loading ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {t("common.loading")}
            </div>
          ) : users.length === 0 ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {t("users.empty")}
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t("users.columns.user")}</TableHead>
                  <TableHead>{t("users.columns.role")}</TableHead>
                  <TableHead>{t("users.columns.leaderboard")}</TableHead>
                  <TableHead>{t("users.columns.reviews")}</TableHead>
                  <TableHead className="text-right">
                    {t("users.columns.actions")}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {users.map((user) => {
                  const isBusy = busyUserId === user.id;
                  const isWholeExcluded = Boolean(
                    user.activeWholeAccountExclusionId,
                  );
                  const isEffectiveAdmin =
                    user.role === "admin" || user.isEnvAdmin;
                  const isEnvOnlyAdmin =
                    user.isEnvAdmin && user.role !== "admin";
                  const disableDemoteSelf =
                    user.id === currentUserId &&
                    user.role === "admin" &&
                    !user.isEnvAdmin;

                  return (
                    <TableRow key={user.id}>
                      <TableCell className="max-w-[260px]">
                        <div className="flex min-w-0 flex-col">
                          <span
                            className="truncate font-medium text-foreground"
                            title={user.name}
                          >
                            {user.name}
                          </span>
                          <span
                            className="truncate text-xs text-muted-foreground"
                            title={`@${user.username} · ${user.email}`}
                          >
                            @{user.username} · {user.email}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={isEffectiveAdmin ? "default" : "secondary"}
                          >
                            {isEffectiveAdmin
                              ? t("users.roleAdmin")
                              : t("users.roleUser")}
                          </Badge>
                          {user.isEnvAdmin ? (
                            <Badge variant="outline">
                              {t("users.envAdminBadge")}
                            </Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant={
                              isWholeExcluded ? "destructive" : "secondary"
                            }
                          >
                            {isWholeExcluded
                              ? t("users.leaderboardExcluded")
                              : t("users.leaderboardActive")}
                          </Badge>
                          {!isWholeExcluded &&
                          user.activeExclusionsCount > 0 ? (
                            <Badge variant="outline">
                              {t("users.partialExclusions", {
                                count: user.activeExclusionsCount,
                              })}
                            </Badge>
                          ) : null}
                        </div>
                      </TableCell>
                      <TableCell>{user.recentReviewCount}</TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-2">
                          <Button
                            asChild
                            size="xs"
                            variant="secondary"
                            className="gap-1"
                          >
                            <Link href={buildAdminUserUsageHref(user.id)}>
                              <LayoutDashboard className="size-3" />
                              {t("users.viewDashboard")}
                            </Link>
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={
                              isBusy || disableDemoteSelf || isEnvOnlyAdmin
                            }
                            onClick={() =>
                              void patchUser(user.id, {
                                role: user.role === "admin" ? "user" : "admin",
                              })
                            }
                          >
                            {isEnvOnlyAdmin
                              ? t("users.envAdminManaged")
                              : user.role === "admin"
                                ? t("users.demoteUser")
                                : t("users.promoteAdmin")}
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant={
                              isWholeExcluded ? "secondary" : "destructive"
                            }
                            disabled={isBusy}
                            onClick={() =>
                              void patchUser(user.id, {
                                leaderboardExcluded: !isWholeExcluded,
                              })
                            }
                          >
                            {isWholeExcluded
                              ? t("users.restoreLeaderboard")
                              : t("users.excludeLeaderboard")}
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {total > PAGE_SIZE || offset > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground">
          <span>
            {t("users.paginationSummary", {
              page: currentPage,
              totalPages,
              total,
            })}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || offset === 0}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              {t("users.prevPage")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={loading || !hasMore}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              {t("users.nextPage")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
