import { createHash } from "node:crypto";

export const AVATAR_MAX_BYTES = 256 * 1024;
export const AVATAR_MAX_UPLOAD_BODY_BYTES = 384 * 1024;
export const AVATAR_TARGET_SIZE_PX = 256;

export type AllowedAvatarMimeType = "image/png" | "image/jpeg" | "image/webp";

type AvatarValidationErrorCode =
  | "EMPTY_FILE"
  | "IMAGE_TOO_LARGE"
  | "INVALID_IMAGE_TYPE";

export type AvatarValidationResult =
  | {
      ok: true;
      mimeType: AllowedAvatarMimeType;
      sha256: string;
      byteSize: number;
    }
  | {
      ok: false;
      code: AvatarValidationErrorCode;
    };

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function detectAllowedAvatarMimeType(
  bytes: Uint8Array,
): AllowedAvatarMimeType | null {
  if (bytes.byteLength >= PNG_MAGIC.length) {
    let isPng = true;
    for (let i = 0; i < PNG_MAGIC.length; i++) {
      if (bytes[i] !== PNG_MAGIC[i]) {
        isPng = false;
        break;
      }
    }
    if (isPng) {
      return "image/png";
    }
  }

  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }

  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  ) {
    return "image/webp";
  }

  return null;
}

export function validateAvatarBytes(bytes: Uint8Array): AvatarValidationResult {
  if (bytes.byteLength === 0) {
    return { ok: false, code: "EMPTY_FILE" };
  }

  if (bytes.byteLength > AVATAR_MAX_BYTES) {
    return { ok: false, code: "IMAGE_TOO_LARGE" };
  }

  const mimeType = detectAllowedAvatarMimeType(bytes);
  if (!mimeType) {
    return { ok: false, code: "INVALID_IMAGE_TYPE" };
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex");

  return {
    ok: true,
    mimeType,
    sha256,
    byteSize: bytes.byteLength,
  };
}

export function buildUserAvatarUrl(userId: string, sha256: string): string {
  return `/api/avatars/${encodeURIComponent(userId)}?v=${sha256.slice(0, 12)}`;
}
