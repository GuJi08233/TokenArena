"use client";

import { ArrowLeftRight, Check, Search, Users } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, useEffect, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { buildAdminUserUsageHref } from "@/components/usage/filter-query";
import { Link, useRouter } from "@/i18n/navigation";
import { cn } from "@/lib/utils";

type SwitcherUserItem = {
  id: string;
  name: string;
  username: string;
  email: string;
  role: "user" | "admin";
  isEnvAdmin: boolean;
  activeWholeAccountExclusionId: string | null;
};

type AdminUserSwitcherProps = {
  activeUserId?: string;
  mode?: "switch" | "inspect";
  className?: string;
};

const SWITCHER_LIMIT = 15;
const SEARCH_DEBOUNCE_MS = 200;

type SwitcherListState = {
  users: SwitcherUserItem[];
  status: "idle" | "loading" | "error";
};

function AdminUserSwitcherInner({
  activeUserId,
  mode = "switch",
  className,
}: AdminUserSwitcherProps) {
  const t = useTranslations("admin.userUsage");
  const { push } = useRouter();
  const searchParams = useSearchParams();
  const [open, setOpen] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [listState, setListState] = useState<SwitcherListState>({
    users: [],
    status: "idle",
  });

  useEffect(() => {
    if (!open) {
      return;
    }

    const controller = new AbortController();
    const normalizedQuery = searchInput.trim().replace(/^@+/, "");

    const timer = window.setTimeout(
      async () => {
        setListState((prev) => ({ ...prev, status: "loading" }));
        try {
          const params = new URLSearchParams({
            limit: String(SWITCHER_LIMIT),
          });
          if (normalizedQuery) {
            params.set("q", normalizedQuery);
          }

          const response = await fetch(
            `/api/admin/users?${params.toString()}`,
            {
              cache: "no-store",
              signal: controller.signal,
            },
          );
          if (!response.ok) {
            setListState((prev) => ({ ...prev, status: "error" }));
            return;
          }

          const body = (await response.json()) as {
            users?: SwitcherUserItem[];
          };
          setListState({
            users: body.users ?? [],
            status: "idle",
          });
        } catch (error) {
          if ((error as Error).name !== "AbortError") {
            setListState((prev) => ({ ...prev, status: "error" }));
          }
        }
      },
      normalizedQuery ? SEARCH_DEBOUNCE_MS : 0,
    );

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, searchInput]);

  const handleSelectUser = (userId: string) => {
    setOpen(false);
    setSearchInput("");
    if (userId === activeUserId) {
      return;
    }
    push(
      buildAdminUserUsageHref(userId, {
        preserveRangeFromSearch: searchParams.toString(),
      }),
    );
  };

  const TriggerIcon = mode === "inspect" ? Users : ArrowLeftRight;
  const triggerLabel =
    mode === "inspect" ? t("inspectOtherAction") : t("switchUserAction");

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (!nextOpen) {
          setSearchInput("");
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn("h-8 gap-1.5", className)}
        >
          <TriggerIcon className="size-3.5" />
          <span>{triggerLabel}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 gap-0 overflow-hidden p-0">
        <div className="border-b border-border/60 p-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t("switcherPlaceholder")}
              aria-label={t("switcherPlaceholder")}
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>

        <div
          role="listbox"
          aria-label={triggerLabel}
          className="max-h-72 space-y-0.5 overflow-y-auto p-1.5"
        >
          {listState.status === "loading" ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {t("switcherLoading")}
            </div>
          ) : listState.status === "error" ? (
            <div className="py-6 text-center text-xs text-destructive">
              {t("switcherLoadFailed")}
            </div>
          ) : listState.users.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">
              {t("switcherEmpty")}
            </div>
          ) : (
            listState.users.map((user) => {
              const isSelected = user.id === activeUserId;
              const isEffectiveAdmin = user.role === "admin" || user.isEnvAdmin;
              const isExcluded = Boolean(user.activeWholeAccountExclusionId);

              return (
                <button
                  key={user.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => handleSelectUser(user.id)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                    isSelected
                      ? "bg-muted font-medium text-foreground"
                      : "text-foreground/90 hover:bg-muted/60",
                  )}
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium">{user.name}</span>
                      {isEffectiveAdmin ? (
                        <Badge
                          variant="secondary"
                          className="h-4 shrink-0 px-1 text-[10px]"
                        >
                          {t("roleAdmin")}
                        </Badge>
                      ) : null}
                      {isExcluded ? (
                        <Badge
                          variant="destructive"
                          className="h-4 shrink-0 px-1 text-[10px]"
                        >
                          {t("excludedBadge")}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      @{user.username} · {user.email}
                    </div>
                  </div>
                  {isSelected ? (
                    <Check className="size-3.5 shrink-0 text-primary" />
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/20 px-2.5 py-2">
          <Button
            asChild
            variant="ghost"
            size="xs"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => setOpen(false)}
          >
            <Link href="/admin?tab=users">{t("manageAllUsers")}</Link>
          </Button>
          {activeUserId ? (
            <Button
              asChild
              variant="ghost"
              size="xs"
              onClick={() => setOpen(false)}
            >
              <Link href="/usage">{t("myDashboardAction")}</Link>
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function AdminUserSwitcher(props: AdminUserSwitcherProps) {
  return (
    <Suspense fallback={null}>
      <AdminUserSwitcherInner {...props} />
    </Suspense>
  );
}
