// Best-in-class client-side image compression for compact Cloudflare D1 storage.
// Converts photos to WebP (with automatic JPEG fallback on older browsers) and
// progressively scales dimensions + quality to stay well under D1 row limits.

export const D1_MAX_FILE_BYTES = 750 * 1024; // 750 KB binary (~1 MB base64, safely under D1 row limit)

function replaceFileExtension(fileName: string, newExt: string): string {
  const clean = (fileName || 'image').replace(/\.[^/.]+$/, '');
  return `${clean}.${newExt}`;
}

function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image for compression.'));
    };
    img.src = url;
  });
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

function detectBestImageMime(canvas: HTMLCanvasElement): { mime: 'image/webp' | 'image/jpeg'; ext: 'webp' | 'jpg' } {
  try {
    const probe = canvas.toDataURL('image/webp', 0.6);
    if (probe.startsWith('data:image/webp')) {
      return { mime: 'image/webp', ext: 'webp' };
    }
  } catch {
    // Fallback below
  }
  return { mime: 'image/jpeg', ext: 'jpg' };
}

export interface CompressImageOptions {
  maxDimension?: number;
  targetMaxBytes?: number;
  initialQuality?: number;
}

/**
 * Compress an image File to WebP (or JPEG fallback). Non-image files and SVGs are returned unchanged.
 */
export async function compressImageFile(
  file: File,
  options: CompressImageOptions = {}
): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/svg+xml') {
    return file;
  }

  // Keep tiny animated GIFs untouched if already compact
  if (file.type === 'image/gif' && file.size <= 120 * 1024) {
    return file;
  }

  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return file;
  }

  const maxDimension = options.maxDimension ?? 1280;
  const targetMaxBytes = options.targetMaxBytes ?? 280 * 1024;
  const initialQuality = options.initialQuality ?? 0.72;

  try {
    const img = await loadImageFromFile(file);
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (!naturalW || !naturalH) return file;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;

    const { mime, ext } = detectBestImageMime(canvas);

    const steps = [
      { dim: maxDimension, q: initialQuality },
      { dim: Math.min(maxDimension, 960), q: 0.62 },
      { dim: Math.min(maxDimension, 720), q: 0.52 },
      { dim: Math.min(maxDimension, 560), q: 0.44 },
    ];

    let bestBlob: Blob | null = null;
    for (const step of steps) {
      const scale = Math.min(1, step.dim / Math.max(naturalW, naturalH));
      const width = Math.max(1, Math.round(naturalW * scale));
      const height = Math.max(1, Math.round(naturalH * scale));
      canvas.width = width;
      canvas.height = height;
      ctx.clearRect(0, 0, width, height);
      if (mime === 'image/jpeg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);
      }
      ctx.drawImage(img, 0, 0, width, height);

      const blob = await canvasToBlob(canvas, mime, step.q);
      if (!blob) continue;
      if (!bestBlob || blob.size < bestBlob.size) {
        bestBlob = blob;
      }
      if (blob.size <= targetMaxBytes) {
        break;
      }
    }

    if (!bestBlob) return file;

    // Only keep compressed output if it saves space or converts a large photo into WebP/JPEG
    if (bestBlob.size >= file.size && file.type === mime && file.size <= targetMaxBytes) {
      return file;
    }

    return new File([bestBlob], replaceFileExtension(file.name, ext), {
      type: bestBlob.type || mime,
      lastModified: Date.now(),
    });
  } catch {
    return file;
  }
}

/**
 * Compress an image File and return a compact Data URL (ideal for avatars, school logos, inline previews).
 */
export async function compressImageToDataUrl(
  file: File,
  options: CompressImageOptions = {}
): Promise<string> {
  const compressed = await compressImageFile(file, {
    maxDimension: options.maxDimension ?? 512,
    targetMaxBytes: options.targetMaxBytes ?? 90 * 1024,
    initialQuality: options.initialQuality ?? 0.72,
  });

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read compressed image.'));
    reader.readAsDataURL(compressed);
  });
}
