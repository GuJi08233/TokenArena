"use client";

import { RefreshCw, Search } from "lucide-react";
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

export function AdminUsersPanel({ currentUserId }: AdminUsersPanelProps) {
  const t = useTranslations("admin");
  const [searchInput, setSearchInput] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  const loadUsers = useCallback(
    async (query: string) => {
      setLoading(true);
      setFeedback(null);
      try {
        const params = new URLSearchParams({ limit: "50" });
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
        const body = (await response.json()) as { users?: AdminUserRow[] };
        setUsers(body.users ?? []);
      } catch {
        setFeedback({ type: "error", message: t("common.loadFailed") });
      } finally {
        setLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    void loadUsers(activeQuery);
  }, [activeQuery, loadUsers]);

  function handleSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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

  return (
    <div className="space-y-4">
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
          onClick={() => void loadUsers(activeQuery)}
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
        <CardContent className="p-0">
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
                  const disableDemoteSelf =
                    user.id === currentUserId &&
                    user.role === "admin" &&
                    !user.isEnvAdmin;

                  return (
                    <TableRow key={user.id}>
                      <TableCell>
                        <div className="flex flex-col">
                          <span className="font-medium text-foreground">
                            {user.name}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            @{user.username} · {user.email}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1.5">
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
                        <div className="flex items-center gap-1.5">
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
                        <div className="inline-flex items-center justify-end gap-2">
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={isBusy || disableDemoteSelf}
                            onClick={() =>
                              void patchUser(user.id, {
                                role: user.role === "admin" ? "user" : "admin",
                              })
                            }
                          >
                            {user.role === "admin"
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
    </div>
  );
}
