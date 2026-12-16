"use client";

/**
 * Uploads, to the folder the site serves from.
 *
 * Before this, an upload was held in the draft as a data URL. That made the
 * panel's preview look right and the site show nothing: published.ts strips
 * `data:` values on purpose, because a base64 blob in a content file would be
 * committed into the repo, inflate every page that shows the image, and 404 on
 * anything that re-fetched it. The preview lied, and the only clue was a broken
 * image after a deploy.
 *
 * So a file now goes to the server and what gets stored is its URL — a real
 * address the browser, the build and a visitor all resolve the same way.
 *
 * WHERE THE FILES ARE
 *
 * Under public_html/uploads/media, served by the web server straight from the
 * disk at /uploads/media/... Not behind the API: that would mean every image
 * on every page waking a Node process on shared hosting, to decide something
 * that was never a decision. The API is only the way files get PUT there, and
 * listed, and removed — the three things that need to know who is asking.
 *
 * The stored value is a site-relative path now, not an absolute URL into a
 * bucket. One consequence worth knowing: the pages no longer depend on a third
 * party being up to show an image.
 *
 * Images are still converted to webp first. Every image in public/ is a resized
 * webp, which is why 291 of them come to 11 MB; uploading a 4 MB phone photo
 * untouched would quietly undo that.
 */

import { prepareImage, type PreparedImage } from "./image";
import {
  canCompressVideo,
  compressVideo,
  extensionFor,
  needsCompression,
  readVideoFacts,
  TARGET_BYTES as VIDEO_TARGET,
  type VideoFacts,
} from "./video";
import { api, ApiError } from "./api";

/** Where an upload is served from, which is also how one is recognised later. */
const PUBLIC_PREFIX = "/uploads/media/";

/** The bucket uploads used to live in. Kept only to recognise an old URL. */
const BUCKET = process.env.NEXT_PUBLIC_SUPABASE_BUCKET ?? "media";

/**
 * As much as one upload may be.
 *
 * Was 200 MB, which the bucket would take. The API reads a body into memory,
 * so this is now what it will hold at once -- and saying the same number here
 * means an oversized file is refused before somebody spends a minute uploading
 * it, rather than after, by a 413.
 */
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

export type Uploaded = {
  /** The public URL to store and render. */
  url: string;
  /** The path under the media folder, so the file can be removed later. */
  path: string;
  bytes: number;
  width?: number;
  height?: number;
};

/**
 * Whether uploads can go anywhere other than the draft.
 *
 * Always, now. It used to mean "are there Supabase credentials in this
 * build", which was a real question because a developer could have none; the
 * API is same-origin and is either up or not, and "not" is a failed upload
 * with a message rather than a field that quietly refuses to accept a file.
 *
 * Kept as a function so the three call sites do not have to change, and
 * because a build-time flag here would be the wrong shape for a server that
 * can be down at ten and up at ten past.
 */
export const canUpload = () => true;

/* The unique name is made on the server now.
 *
 * It used to be built here -- a timestamp, some noise, and the original name
 * scrubbed -- because the browser was choosing the path in the bucket. The
 * endpoint builds its own from a uuid and takes the extension from the content
 * type rather than the name, so "cv.pdf.exe" cannot talk its way in. Doing it
 * in both places would mean two rules for one guarantee.
 */

/**
 * Send one file, and take the server's word for where it landed.
 *
 * The body is the file itself with its type in a header -- no multipart. Both
 * callers are ours, and a multipart parser is a sharp piece of code to write
 * and a dependency to audit for an encoding nothing here needs.
 */
async function put(folder: string, filename: string, body: Blob, contentType: string): Promise<Uploaded> {
  try {
    const result = await api<{ path: string; url: string; bytes: number }>(
      "/api/uploads/media",
      {
        method: "POST",
        raw: body,
        type: contentType,
        query: { folder, name: filename },
      },
    );
    return { url: result.url, path: result.path, bytes: result.bytes };
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) {
        throw new Error("You have been signed out. Sign in again and the upload will work.");
      }
      if (error.status === 403) {
        throw new Error("You do not have permission to upload. Ask a super admin to check your access.");
      }
      /* 413 and 415 already say what is wrong and in what units, so they are
         passed through rather than rewritten into something vaguer. */
      throw new Error(error.message);
    }
    throw error;
  }
}

/**
 * Compress to the budget, then upload. Returns the URL to store.
 *
 * `prepared` comes back too, so the panel can say what happened to the file —
 * an editor who hands over a 9 MB photograph should see that it became 280 KB
 * rather than wonder whether it uploaded at all.
 */
export async function uploadImage(
  file: File,
  folder = "uploads",
): Promise<Uploaded & { prepared: PreparedImage }> {
  const prepared = await prepareImage(file);

  const result = await put(folder, prepared.filename, prepared.blob, "image/webp");
  return { ...result, width: prepared.width, height: prepared.height, prepared };
}

/**
 * Compress if it is worth it, then upload.
 *
 * A file already under budget is sent untouched: re-encoding it would take the
 * same real-time minute and make it worse, since the second pass starts from
 * the first one's artefacts.
 */
export async function uploadVideo(
  file: File,
  folder = "video",
  {
    onProgress,
    signal,
    compress,
  }: {
    onProgress?: (fraction: number) => void;
    signal?: AbortSignal;
    /** False uploads as-is even when oversized. The caller owns that choice. */
    compress?: boolean;
  } = {},
): Promise<Uploaded & { facts: VideoFacts; compressed: boolean }> {
  if (!/\.(mp4|webm)$/i.test(file.name)) {
    throw new Error("Use an mp4 or webm. Other formats will not play in every browser.");
  }

  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error(
      `That file is ${(file.size / 1024 / 1024).toFixed(0)} MB, past what this can read. ` +
        `Compress it below ${MAX_VIDEO_BYTES / 1024 / 1024} MB first.`,
    );
  }

  const facts = await readVideoFacts(file);

  /* `compress: false` means the caller has already asked and been told no, or
     the file is small enough that nobody was asked. Either way it is not this
     function's place to spend a minute of someone's time unprompted. */
  if (compress === false || !needsCompression(facts, VIDEO_TARGET)) {
    const result = await put(folder, file.name, file, file.type || "video/mp4");
    return { ...result, facts, compressed: false };
  }

  if (!canCompressVideo()) {
    throw new Error(
      `That clip is ${(file.size / 1024 / 1024).toFixed(1)} MB and this browser cannot ` +
        `re-encode video. Compress it below ${VIDEO_TARGET / 1024 / 1024} MB, or use Chrome, Edge or Firefox.`,
    );
  }

  const compressed = await compressVideo(file, { target: VIDEO_TARGET, onProgress, signal });

  /* If the re-encode somehow came out larger — a very short clip at a high
     bitrate can — the original is the better file. */
  if (compressed.bytes >= file.size) {
    const result = await put(folder, file.name, file, file.type || "video/mp4");
    return { ...result, facts, compressed: false };
  }

  const name = file.name.replace(/\.[a-z0-9]+$/i, "") + "." + extensionFor(compressed.mimeType);
  const result = await put(folder, name, compressed.blob, compressed.mimeType);
  return { ...result, facts, compressed: true };
}

/** One file already uploaded, as the gallery lists it. */
export type StoredFile = {
  url: string;
  path: string;
  /** Just the filename, which is what the gallery shows. */
  name: string;
  bytes: number;
  uploadedAt: string;
};

/**
 * What is already in a folder, newest first.
 *
 * The galleries used to show only the manifest of files committed into
 * public/, so an upload vanished the moment it was made: it was on the disk
 * and on the page, but the picker that was meant to find it again had never
 * heard of it. Anyone wanting it on a second page had to upload it twice.
 *
 * Returns [] rather than throwing when storage is not configured — a gallery
 * with nothing uploaded in it is still a usable gallery.
 */
export async function listUploads(folder: string): Promise<StoredFile[]> {
  try {
    const { files } = await api<{ files: StoredFile[] }>("/api/uploads/media", {
      query: { folder },
    });
    return files;
  } catch {
    /* [] rather than throwing. A gallery with nothing uploaded in it is still
       a usable gallery -- it still shows everything committed into public/ --
       and an editor who came here to pick an existing picture should not be
       met with an error because the listing failed. */
    return [];
  }
}

/**
 * Delete one upload, loudly.
 *
 * removeUpload below swallows its errors because its callers are tidying up
 * after themselves and a failure changes nothing. This one is a button an
 * editor pressed, so a refusal has to reach them rather than leave the file
 * sitting there looking deleted.
 */
export async function deleteUpload(path: string) {
  try {
    await api("/api/uploads/media", { method: "DELETE", query: { path } });
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      throw new Error("You do not have permission to delete uploads. Ask a super admin to check your access.");
    }
    throw error instanceof Error ? error : new Error("That file could not be deleted.");
  }
}

/** Remove a file that was uploaded here. Quiet on failure — see the callers. */
export async function removeUpload(path: string) {
  await deleteUpload(path).catch(() => {});
}

/* Two shapes count as ours, and the older one has to keep counting.
 *
 * An upload made today is `/uploads/media/folder/name.webp`. One made before
 * the move is an absolute URL into the Supabase bucket, and those values are
 * still sitting in content that nobody has edited since. Recognising only the
 * new shape would make every old upload look like a file committed into
 * public/ -- which is to say, undeletable through the panel and unrecognised
 * by the gallery it came from.
 *
 * Nothing rewrites the old ones. They are addresses that still resolve, and a
 * migration that rewrote them would be editing content to fix plumbing. They
 * stop resolving when Supabase is switched off, and that is the moment to look
 * at them, not this one. */
const LEGACY_MARKER = `/storage/v1/object/public/${BUCKET}/`;

/** Whether a stored value is one of ours, rather than a path in public/. */
export function isUploadedUrl(value: string) {
  if (value.startsWith(PUBLIC_PREFIX)) return true;
  return /^https?:\/\//.test(value) && value.includes(LEGACY_MARKER);
}

/** The path inside one of our URLs, or null if it is not one. */
export function pathFromUrl(value: string) {
  if (value.startsWith(PUBLIC_PREFIX)) {
    const path = value.slice(PUBLIC_PREFIX.length);
    return path ? decodeURIComponent(path.split("?")[0]) : null;
  }
  if (!isUploadedUrl(value)) return null;
  const path = value.slice(value.indexOf(LEGACY_MARKER) + LEGACY_MARKER.length);
  return path ? decodeURIComponent(path.split("?")[0]) : null;
}

/**
 * Files are no longer deleted when a field is pointed somewhere else.
 *
 * It used to delete the previous file as soon as a new one was uploaded, and
 * that is a step too early: the new URL is not in the database until Save is
 * pressed. An editor who uploaded twice, or uploaded and then navigated away,
 * left the stored content pointing at a file that had already been removed —
 * a banner that 404s, with nothing in the panel to say why.
 *
 * An orphaned file costs a few megabytes of disk. A deleted file that the
 * site still references costs a broken page. Keeping both is the wrong trade
 * only if storage is scarce, and it is not.
 */


/**
 * The natural size of an image already on a URL.
 *
 * Needed because an image chosen from the gallery arrives as a path with no
 * dimensions attached, and the renderer needs both: next/image reserves the
 * space before the file loads, which is what stops an article jumping as it
 * comes in. Guessing a 4:3 default turns every portrait photograph into a
 * wrongly-shaped hole.
 */
export function measureImage(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const probe = new window.Image();
    probe.onload = () =>
      resolve({ width: probe.naturalWidth || 1600, height: probe.naturalHeight || 1200 });
    probe.onerror = () => reject(new Error("That image could not be loaded."));

    /* Deliberately no crossOrigin. Setting it turns this into a CORS request,
       which fails outright on any host that does not send the headers — and
       all this needs is naturalWidth, which is readable from a tainted image.
       Asking for permission that is not required only creates ways to fail. */
    probe.decoding = "async";
    probe.src = src;
  });
}
