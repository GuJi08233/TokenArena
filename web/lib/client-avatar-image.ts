const AVATAR_CLIENT_MAX_RAW_BYTES = 10 * 1024 * 1024;
const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_TARGET_SIZE_PX = 256;

const ALLOWED_INPUT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export type ClientAvatarErrorCode =
  | "INVALID_IMAGE_TYPE"
  | "IMAGE_TOO_LARGE"
  | "DECODE_FAILED";

export class ClientAvatarError extends Error {
  readonly code: ClientAvatarErrorCode;

  constructor(code: ClientAvatarErrorCode) {
    super(code);
    this.code = code;
  }
}

async function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function decodeImageSource(file: File): Promise<{
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
}> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      };
    } catch {
      // Fallback to HTMLImageElement below.
    }
  }

  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth,
        height: img.naturalHeight,
        cleanup: () => URL.revokeObjectURL(objectUrl),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new ClientAvatarError("DECODE_FAILED"));
    };
    img.src = objectUrl;
  });
}

export async function prepareAvatarUploadBlob(file: File): Promise<Blob> {
  if (file.type && !ALLOWED_INPUT_TYPES.has(file.type)) {
    throw new ClientAvatarError("INVALID_IMAGE_TYPE");
  }

  if (file.size === 0) {
    throw new ClientAvatarError("INVALID_IMAGE_TYPE");
  }

  if (file.size > AVATAR_CLIENT_MAX_RAW_BYTES) {
    throw new ClientAvatarError("IMAGE_TOO_LARGE");
  }

  const decoded = await decodeImageSource(file);
  try {
    const { source, width, height } = decoded;
    if (width <= 0 || height <= 0) {
      throw new ClientAvatarError("DECODE_FAILED");
    }

    const side = Math.min(width, height);
    const sx = Math.floor((width - side) / 2);
    const sy = Math.floor((height - side) / 2);

    const canvas = document.createElement("canvas");
    canvas.width = AVATAR_TARGET_SIZE_PX;
    canvas.height = AVATAR_TARGET_SIZE_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new ClientAvatarError("DECODE_FAILED");
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      source,
      sx,
      sy,
      side,
      side,
      0,
      0,
      AVATAR_TARGET_SIZE_PX,
      AVATAR_TARGET_SIZE_PX,
    );

    const attempts: Array<{ mimeType: string; quality: number }> = [
      { mimeType: "image/webp", quality: 0.85 },
      { mimeType: "image/webp", quality: 0.72 },
      { mimeType: "image/jpeg", quality: 0.85 },
      { mimeType: "image/jpeg", quality: 0.72 },
    ];

    for (const attempt of attempts) {
      const blob = await canvasToBlob(
        canvas,
        attempt.mimeType,
        attempt.quality,
      );
      if (
        blob &&
        blob.size > 0 &&
        blob.size <= AVATAR_MAX_BYTES &&
        ALLOWED_INPUT_TYPES.has(blob.type)
      ) {
        return blob;
      }
    }

    throw new ClientAvatarError("IMAGE_TOO_LARGE");
  } finally {
    decoded.cleanup();
  }
}
