"use client";

import Image from "next/image";
import { useTranslations } from "next-intl";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useRouter } from "@/i18n/navigation";
import { authClient } from "@/lib/auth-client";
import { getAuthErrorMessage } from "@/lib/auth-errors";
import {
  isValidUsername,
  normalizeUsername,
  USERNAME_MAX_LENGTH,
  USERNAME_MIN_LENGTH,
  USERNAME_TAKEN_ERROR_MESSAGE,
} from "@/lib/auth-username";
import {
  ClientAvatarError,
  prepareAvatarUploadBlob,
} from "@/lib/client-avatar-image";
import { emitPreferenceSavedNotice } from "@/lib/usage/preference-notice";
import type { ProjectMode } from "@/lib/usage/types";

type AccountIdentityCardProps = {
  initialName?: string;
  initialUsername?: string;
  initialImage?: string | null;
  onImageChange?: (nextImage: string | null) => void;
  requireUsernameSetup?: boolean;
  initialBio: string | null;
  preferenceSnapshot: {
    timezone: string;
    projectMode: ProjectMode;
    publicProfileEnabled: boolean;
  };
};

type FormStatus = {
  nameError: string | null;
  usernameError: string | null;
  formError: string | null;
  successMessage: string | null;
  isSubmitting: boolean;
  justSaved: boolean;
};

type FormStatusAction =
  | { type: "RESET_ALL" }
  | { type: "SET_NAME_ERROR"; error: string }
  | { type: "SET_USERNAME_ERROR"; error: string }
  | { type: "SET_FORM_ERROR"; error: string }
  | { type: "SET_SUCCESS"; message: string }
  | { type: "SET_SUBMITTING"; value: boolean }
  | { type: "SET_JUST_SAVED"; value: boolean }
  | { type: "CLEAR_JUST_SAVED" };

const initialFormStatus: FormStatus = {
  nameError: null,
  usernameError: null,
  formError: null,
  successMessage: null,
  isSubmitting: false,
  justSaved: false,
};

function formStatusReducer(
  state: FormStatus,
  action: FormStatusAction,
): FormStatus {
  switch (action.type) {
    case "RESET_ALL":
      return {
        ...state,
        nameError: null,
        usernameError: null,
        formError: null,
        successMessage: null,
        justSaved: false,
      };
    case "SET_NAME_ERROR":
      return { ...state, nameError: action.error };
    case "SET_USERNAME_ERROR":
      return { ...state, usernameError: action.error };
    case "SET_FORM_ERROR":
      return { ...state, formError: action.error };
    case "SET_SUCCESS":
      return { ...state, successMessage: action.message };
    case "SET_SUBMITTING":
      return { ...state, isSubmitting: action.value };
    case "SET_JUST_SAVED":
      return { ...state, justSaved: action.value };
    case "CLEAR_JUST_SAVED":
      return { ...state, justSaved: false };
    default:
      return state;
  }
}

export function AccountIdentityCard({
  initialName = "",
  initialUsername = "",
  initialImage = null,
  onImageChange,
  requireUsernameSetup = false,
  initialBio,
  preferenceSnapshot,
}: AccountIdentityCardProps) {
  const { push, refresh } = useRouter();
  const t = useTranslations("usage.settings");
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const [avatarOverride, setAvatarOverride] = useState<
    string | null | undefined
  >(undefined);
  const [failedAvatarSrc, setFailedAvatarSrc] = useState<string | null>(null);
  const [avatarBusy, setAvatarBusy] = useState<"upload" | "remove" | null>(
    null,
  );
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [avatarNotice, setAvatarNotice] = useState<string | null>(null);
  const currentAvatarImage =
    avatarOverride !== undefined ? avatarOverride : (initialImage ?? null);
  const avatarImageFailed = Boolean(
    currentAvatarImage && failedAvatarSrc === currentAvatarImage,
  );
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- form input, initial value from prop
  const [name, setName] = useState(initialName);
  // react-doctor-disable-next-line react-doctor/no-derived-useState -- form input, initial value from prop
  const [username, setUsername] = useState(initialUsername);
  const savedName = useRef(initialName);
  const savedUsername = useRef(initialUsername);
  const [bio, setBio] = useState(initialBio ?? "");
  const savedBio = useRef(initialBio ?? "");
  const [status, dispatch] = useReducer(formStatusReducer, initialFormStatus);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    setName(initialName);
    setUsername(initialUsername);
    savedName.current = initialName;
    savedUsername.current = initialUsername;
  }, [initialName, initialUsername]);

  useEffect(() => {
    setBio(initialBio ?? "");
    savedBio.current = initialBio ?? "";
  }, [initialBio]);

  useEffect(() => {
    if (!status.justSaved) {
      return;
    }

    const timeout = window.setTimeout(() => {
      dispatch({ type: "CLEAR_JUST_SAVED" });
    }, 2500);

    return () => window.clearTimeout(timeout);
  }, [status.justSaved]);

  const normalizedUsername = useMemo(
    () => normalizeUsername(username),
    [username],
  );

  const hasIdentityChanges =
    name.trim() !== savedName.current.trim() ||
    normalizedUsername !== savedUsername.current;

  const hasBioChanges = bio.trim() !== savedBio.current.trim();

  const hasChanges = hasIdentityChanges || hasBioChanges;

  const saveBio = async (nextBio: string) => {
    const response = await fetch("/api/usage/preferences", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        bio: nextBio.trim() ? nextBio.trim() : null,
      }),
    });
    const payload = (await response.json().catch(() => null)) as {
      error?: unknown;
      bio?: string | null;
    } | null;

    if (!response.ok) {
      throw new Error(
        typeof payload?.error === "string" ? payload.error : t("saveFailed"),
      );
    }

    const nextSavedBio = typeof payload?.bio === "string" ? payload.bio : "";
    savedBio.current = nextSavedBio;
    emitPreferenceSavedNotice({
      timezone: preferenceSnapshot.timezone,
      projectMode: preferenceSnapshot.projectMode,
      publicProfileEnabled: preferenceSnapshot.publicProfileEnabled,
      bio: payload?.bio ?? null,
    });
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const trimmedName = name.trim();

    dispatch({ type: "RESET_ALL" });

    let hasError = false;

    if (!trimmedName) {
      dispatch({
        type: "SET_NAME_ERROR",
        error: t("identity.errors.nameRequired"),
      });
      hasError = true;
    } else if (trimmedName.length > 50) {
      dispatch({
        type: "SET_NAME_ERROR",
        error: t("identity.errors.nameTooLong"),
      });
      hasError = true;
    }

    if (!normalizedUsername) {
      dispatch({
        type: "SET_USERNAME_ERROR",
        error: t("identity.errors.usernameRequired"),
      });
      hasError = true;
    } else if (normalizedUsername.length < USERNAME_MIN_LENGTH) {
      dispatch({
        type: "SET_USERNAME_ERROR",
        error: t("identity.errors.usernameTooShort"),
      });
      hasError = true;
    } else if (normalizedUsername.length > USERNAME_MAX_LENGTH) {
      dispatch({
        type: "SET_USERNAME_ERROR",
        error: t("identity.errors.usernameTooLong"),
      });
      hasError = true;
    } else if (!isValidUsername(normalizedUsername)) {
      dispatch({
        type: "SET_USERNAME_ERROR",
        error: t("identity.errors.usernameInvalid"),
      });
      hasError = true;
    }

    if (hasError) {
      return;
    }

    if (!hasChanges && !requireUsernameSetup) {
      return;
    }

    dispatch({ type: "SET_SUBMITTING", value: true });

    try {
      if (hasIdentityChanges || requireUsernameSetup) {
        const result = await authClient.updateUser({
          name: trimmedName,
          username: normalizedUsername,
        });

        if (result.error) {
          const errorMessage = getAuthErrorMessage(
            result.error,
            t("identity.errors.default"),
          );

          dispatch({
            type: "SET_FORM_ERROR",
            error:
              errorMessage === USERNAME_TAKEN_ERROR_MESSAGE
                ? t("identity.errors.usernameTaken")
                : errorMessage,
          });
          return;
        }

        savedName.current = trimmedName;
        savedUsername.current = normalizedUsername;
        dispatch({ type: "SET_SUCCESS", message: t("identity.saved") });
        dispatch({ type: "SET_JUST_SAVED", value: true });

        if (requireUsernameSetup) {
          if (hasBioChanges) {
            await saveBio(bio);
          }
          refresh();
          push("/usage");
          return;
        }

        refresh();
      }

      if (hasBioChanges) {
        await saveBio(bio);
        if (!hasIdentityChanges && !requireUsernameSetup) {
          dispatch({ type: "SET_SUCCESS", message: t("saved") });
          dispatch({ type: "SET_JUST_SAVED", value: true });
        }
        refresh();
      }
    } catch (error) {
      const errorMessage = getAuthErrorMessage(
        error,
        t("identity.errors.default"),
      );

      dispatch({
        type: "SET_FORM_ERROR",
        error:
          errorMessage === USERNAME_TAKEN_ERROR_MESSAGE
            ? t("identity.errors.usernameTaken")
            : errorMessage,
      });
    } finally {
      dispatch({ type: "SET_SUBMITTING", value: false });
    }
  };

  const confirmationValue = savedUsername.current || normalizedUsername;
  const canDeleteAccount =
    confirmationValue.length > 0 && deleteConfirmation === confirmationValue;

  const handleDeleteAccount = async () => {
    if (!canDeleteAccount) {
      return;
    }

    setIsDeleting(true);
    setDeleteError(null);

    try {
      const response = await fetch("/api/auth/delete-user", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ callbackURL: "/login?deleted=1" }),
      });
      const payload = (await response.json().catch(() => null)) as {
        message?: string;
        error?: { message?: string };
      } | null;

      if (!response.ok) {
        throw payload ?? new Error(t("deleteAccount.error"));
      }

      setIsDeleteDialogOpen(false);
      refresh();
      push("/login?deleted=1");
    } catch (error) {
      setDeleteError(getAuthErrorMessage(error, t("deleteAccount.error")));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleAvatarFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }

    setAvatarError(null);
    setAvatarNotice(null);
    setAvatarBusy("upload");

    try {
      const processedBlob = await prepareAvatarUploadBlob(file);
      const formData = new FormData();
      formData.append(
        "file",
        processedBlob,
        processedBlob.type === "image/jpeg" ? "avatar.jpg" : "avatar.webp",
      );

      const response = await fetch("/api/user/avatar", {
        method: "POST",
        body: formData,
      });
      const payload = (await response.json().catch(() => null)) as {
        image?: string;
        error?: string;
      } | null;

      if (!response.ok || typeof payload?.image !== "string") {
        if (payload?.error === "INVALID_IMAGE_TYPE") {
          setAvatarError(t("identity.avatar.errors.invalidType"));
        } else if (payload?.error === "IMAGE_TOO_LARGE") {
          setAvatarError(t("identity.avatar.errors.tooLarge"));
        } else {
          setAvatarError(t("identity.avatar.errors.failed"));
        }
        return;
      }

      setFailedAvatarSrc(null);
      setAvatarOverride(payload.image);
      onImageChange?.(payload.image);
      setAvatarNotice(t("identity.avatar.saved"));
      refresh();
    } catch (error) {
      if (error instanceof ClientAvatarError) {
        if (error.code === "INVALID_IMAGE_TYPE") {
          setAvatarError(t("identity.avatar.errors.invalidType"));
        } else if (error.code === "IMAGE_TOO_LARGE") {
          setAvatarError(t("identity.avatar.errors.tooLarge"));
        } else {
          setAvatarError(t("identity.avatar.errors.failed"));
        }
      } else {
        setAvatarError(t("identity.avatar.errors.failed"));
      }
    } finally {
      setAvatarBusy(null);
    }
  };

  const handleAvatarRemove = async () => {
    setAvatarError(null);
    setAvatarNotice(null);
    setAvatarBusy("remove");

    try {
      const response = await fetch("/api/user/avatar", {
        method: "DELETE",
      });

      if (!response.ok) {
        setAvatarError(t("identity.avatar.errors.failed"));
        return;
      }

      setFailedAvatarSrc(null);
      setAvatarOverride(null);
      onImageChange?.(null);
      setAvatarNotice(t("identity.avatar.removed"));
      refresh();
    } catch {
      setAvatarError(t("identity.avatar.errors.failed"));
    } finally {
      setAvatarBusy(null);
    }
  };

  const avatarInitial =
    (name.trim() || username.trim() || "?").charAt(0).toUpperCase() || "?";

  return (
    <div className="space-y-3">
      {requireUsernameSetup ? (
        <Alert>
          <AlertDescription>{t("identity.setupNotice")}</AlertDescription>
        </Alert>
      ) : null}

      {status.formError ? (
        <Alert variant="destructive">
          <AlertDescription>{status.formError}</AlertDescription>
        </Alert>
      ) : null}

      {status.successMessage && !requireUsernameSetup ? (
        <Alert>
          <AlertDescription>{status.successMessage}</AlertDescription>
        </Alert>
      ) : null}

      {avatarError ? (
        <Alert variant="destructive">
          <AlertDescription>{avatarError}</AlertDescription>
        </Alert>
      ) : null}

      {avatarNotice ? (
        <Alert>
          <AlertDescription>{avatarNotice}</AlertDescription>
        </Alert>
      ) : null}

      <div className="space-y-2 pb-2">
        <Label>{t("identity.avatar.label")}</Label>
        <div className="flex flex-wrap items-center gap-4">
          {currentAvatarImage && !avatarImageFailed ? (
            <Image
              src={currentAvatarImage}
              alt=""
              width={64}
              height={64}
              className="size-16 shrink-0 rounded-full border border-border/60 object-cover"
              onError={() => {
                setFailedAvatarSrc(currentAvatarImage);
              }}
              unoptimized
            />
          ) : (
            <span className="inline-flex size-16 shrink-0 items-center justify-center rounded-full border border-border/60 bg-foreground text-lg font-semibold text-background">
              {avatarInitial}
            </span>
          )}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={avatarInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                className="hidden"
                onChange={handleAvatarFileChange}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={avatarBusy !== null}
                onClick={() => avatarInputRef.current?.click()}
              >
                {avatarBusy === "upload"
                  ? t("identity.avatar.uploading")
                  : t("identity.avatar.upload")}
              </Button>
              {currentAvatarImage ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={avatarBusy !== null}
                  onClick={handleAvatarRemove}
                >
                  {avatarBusy === "remove"
                    ? t("identity.avatar.removing")
                    : t("identity.avatar.remove")}
                </Button>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              {t("identity.avatar.hint")}
            </p>
          </div>
        </div>
      </div>

      <form className="space-y-3" noValidate onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Label htmlFor="settings-name">{t("identity.name")}</Label>
          <Input
            id="settings-name"
            type="text"
            autoComplete="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-invalid={Boolean(status.nameError)}
            aria-describedby="settings-name-help"
          />
          <p
            id="settings-name-help"
            role={status.nameError ? "alert" : undefined}
            className={
              status.nameError
                ? "text-sm text-destructive"
                : "text-xs text-muted-foreground"
            }
          >
            {status.nameError ?? t("identity.nameHint")}
          </p>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="settings-username">{t("identity.username")}</Label>
          <Input
            id="settings-username"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            aria-invalid={Boolean(status.usernameError)}
            aria-describedby="settings-username-help"
          />
          <div
            id="settings-username-help"
            className={
              status.usernameError
                ? "text-sm text-destructive"
                : "space-y-1 text-xs text-muted-foreground"
            }
          >
            {status.usernameError ? (
              <p role="alert">{status.usernameError}</p>
            ) : (
              <>
                <p>{t("identity.usernameHint")}</p>
                <p>
                  {t("identity.usernamePreview", {
                    value:
                      normalizedUsername || t("identity.usernamePlaceholder"),
                  })}
                </p>
              </>
            )}
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="settings-bio">{t("bio")}</Label>
          <textarea
            id="settings-bio"
            value={bio}
            onChange={(event) => setBio(event.target.value.slice(0, 160))}
            placeholder={t("bioPlaceholder")}
            maxLength={160}
            rows={3}
            className="w-full rounded-lg border border-border/60 bg-background px-2.5 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50"
          />
          <div className="text-xs text-muted-foreground">{bio.length}/160</div>
        </div>

        <div className="flex justify-end">
          <Button
            type="submit"
            disabled={
              status.isSubmitting || (!hasChanges && !requireUsernameSetup)
            }
          >
            {status.isSubmitting
              ? t("identity.saving")
              : status.justSaved && !hasChanges
                ? t("saved")
                : t("identity.save")}
          </Button>
        </div>
      </form>

      {!requireUsernameSetup ? (
        <div className="rounded-lg border border-destructive/25 bg-destructive/5 p-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1">
              <div className="font-medium text-destructive">
                {t("deleteAccount.title")}
              </div>
              <p className="text-sm text-muted-foreground">
                {t("deleteAccount.description")}
              </p>
            </div>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setDeleteConfirmation("");
                setDeleteError(null);
                setIsDeleteDialogOpen(true);
              }}
            >
              {t("deleteAccount.trigger")}
            </Button>
          </div>

          <Dialog
            open={isDeleteDialogOpen}
            onOpenChange={(open) => {
              setIsDeleteDialogOpen(open);
              if (!open) {
                setDeleteConfirmation("");
                setDeleteError(null);
              }
            }}
          >
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{t("deleteAccount.dialogTitle")}</DialogTitle>
                <DialogDescription>
                  {t("deleteAccount.dialogDescription")}
                </DialogDescription>
              </DialogHeader>

              {deleteError ? (
                <Alert variant="destructive">
                  <AlertDescription>{deleteError}</AlertDescription>
                </Alert>
              ) : null}

              <div className="space-y-1.5">
                <Label htmlFor="delete-account-confirmation">
                  {t("deleteAccount.confirmLabel", {
                    value: confirmationValue,
                  })}
                </Label>
                <Input
                  id="delete-account-confirmation"
                  type="text"
                  autoComplete="off"
                  value={deleteConfirmation}
                  placeholder={confirmationValue}
                  onChange={(event) =>
                    setDeleteConfirmation(event.target.value)
                  }
                />
              </div>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setIsDeleteDialogOpen(false)}
                  disabled={isDeleting}
                >
                  {t("deleteAccount.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={handleDeleteAccount}
                  disabled={!canDeleteAccount || isDeleting}
                >
                  {isDeleting
                    ? t("deleteAccount.deleting")
                    : t("deleteAccount.confirm")}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      ) : null}
    </div>
  );
}
