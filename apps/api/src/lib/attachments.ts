import { spawn, type ChildProcess } from "node:child_process";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { FastifyRequest } from "fastify";
import type {} from "@fastify/multipart";
import { ERROR_CODES, type Attachment } from "@meridian/contracts";
import type { Prisma } from "../generated/prisma/client";
import { config } from "../config.js";
import {
  AppError,
  badRequest,
  payloadTooLarge,
  serviceUnavailable,
} from "./http.js";
import { userSelect } from "./service-ops.js";

const SIGNING_CONTEXT = "meridian-attachment-download-v1";
const AV_TIMEOUT_MS = 15_000;
const STORAGE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const MAX_FILENAME_LENGTH = 200;
const WEAK_SIGNING_MARKERS = [
  "change-me",
  "changeme",
  "local-development",
  "dev-secret",
  "example",
];

const ALLOWED_MIME_TYPES: Record<string, true> = {
  "application/pdf": true,
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
  "image/gif": true,
  "image/heic": true,
};
const MIME_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-png": "image/png",
  "image/heif": "image/heic",
};
const GENERIC_MIME_TYPES: Record<string, true> = {
  "": true,
  "application/octet-stream": true,
  "binary/octet-stream": true,
};

const EXECUTABLE_PREFIXES: readonly Buffer[] = [
  Buffer.from([0x4d, 0x5a]), // MZ / PE
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]), // Mach-O 32
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]), // Mach-O 64
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Java class / universal binary
  Buffer.from("#!"), // script
];

const EICAR_MARKERS: readonly Buffer[] = [
  Buffer.from("EICAR-STANDARD-ANTIVIRUS-TEST-FILE", "latin1"),
  Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR", "latin1"),
];

const HEIC_BRANDS: Record<string, true> = {
  heic: true,
  heix: true,
  hevc: true,
  hevx: true,
  mif1: true,
  msf1: true,
};

const internalError = (message: string) =>
  new AppError(500, ERROR_CODES.INTERNAL, message);

function maxAttachmentBytes(): number {
  const parsed = Number.parseInt(
    (process.env.ATTACHMENT_MAX_BYTES ?? "").trim(),
    10,
  );
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return config.attachmentMaxBytes > 0
    ? config.attachmentMaxBytes
    : 10 * 1024 * 1024;
}

function attachmentUrlTtlSeconds(): number {
  const parsed = Number.parseInt(
    (process.env.ATTACHMENT_URL_TTL_SECONDS ?? "").trim(),
    10,
  );
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return config.attachmentUrlTtlSeconds > 0
    ? config.attachmentUrlTtlSeconds
    : 300;
}

function configuredAntivirusCommand(): string {
  const raw =
    process.env.ATTACHMENT_AV_COMMAND ?? config.attachmentAntivirusCommand;
  return (raw ?? "").trim();
}

function resolveAttachmentsDir(): string {
  const fromEnv = (process.env.ATTACHMENTS_DIR ?? "").trim();
  const configured = fromEnv || config.attachmentsDir;
  const root = resolve(
    configured || resolve(process.cwd(), "storage", "attachments"),
  );
  const webRoot = resolve(process.cwd(), config.webDistPath);
  if (root === webRoot || root.startsWith(`${webRoot}${sep}`)) {
    throw internalError(
      "Attachment storage must be configured outside the public web root",
    );
  }
  return root;
}

/** Resolves a database storage key to a path inside the private storage root. */
export function attachmentFilePath(storageKey: string): string {
  const segments = storageKey.split("/");
  if (
    segments.length !== 2 ||
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        !STORAGE_SEGMENT.test(segment),
    )
  ) {
    throw internalError("Invalid attachment storage key");
  }
  const root = resolveAttachmentsDir();
  const filePath = resolve(root, storageKey);
  if (!filePath.startsWith(`${root}${sep}`)) {
    throw internalError("Invalid attachment storage key");
  }
  return filePath;
}

export async function deleteAttachmentFile(storageKey: string): Promise<void> {
  let filePath: string;
  try {
    filePath = attachmentFilePath(storageKey);
  } catch {
    return;
  }
  try {
    await rm(filePath, { force: true });
  } catch {
    console.error("attachment file removal failed");
  }
}

export async function deleteAttachmentFiles(
  storageKeys: readonly string[],
): Promise<void> {
  await Promise.all(storageKeys.map((key) => deleteAttachmentFile(key)));
}

/* -------------------------------------------------------------------------- */
/* Signed download URLs                                                        */
/* -------------------------------------------------------------------------- */

function signingKey(): Buffer {
  const explicit = (
    process.env.ATTACHMENT_SIGNING_SECRET ??
    config.attachmentSigningSecret ??
    ""
  ).trim();
  const weak =
    explicit.length < 32 ||
    WEAK_SIGNING_MARKERS.some((marker) =>
      explicit.toLowerCase().includes(marker),
    );
  const secret = weak ? config.jwtSecret : explicit;
  return createHmac("sha256", secret).update(SIGNING_CONTEXT).digest();
}

/** HMAC-SHA256 over workspace, attachment id and expiry (Unix seconds). */
export function signAttachmentDownload(
  workspaceId: string,
  attachmentId: string,
  expiresAtSeconds: number,
): string {
  return createHmac("sha256", signingKey())
    .update(`${workspaceId}:${attachmentId}:${expiresAtSeconds}`)
    .digest("hex");
}

export function verifyAttachmentSignature(
  workspaceId: string,
  attachmentId: string,
  expiresAtSeconds: number,
  signature: string,
): boolean {
  if (!Number.isSafeInteger(expiresAtSeconds)) return false;
  if (!/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(
    signAttachmentDownload(workspaceId, attachmentId, expiresAtSeconds),
    "hex",
  );
  const presented = Buffer.from(signature.toLowerCase(), "hex");
  return (
    presented.length === expected.length && timingSafeEqual(expected, presented)
  );
}

export function createAttachmentDownloadUrl(
  workspaceId: string,
  attachmentId: string,
  ttlSeconds = attachmentUrlTtlSeconds(),
): { url: string; expiresAt: string } {
  const ttl =
    Number.isFinite(ttlSeconds) && ttlSeconds > 0
      ? Math.trunc(ttlSeconds)
      : attachmentUrlTtlSeconds();
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const signature = signAttachmentDownload(workspaceId, attachmentId, expires);
  return {
    url: `/api/v1/attachments/${encodeURIComponent(attachmentId)}/download?expires=${expires}&signature=${signature}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  };
}

/* -------------------------------------------------------------------------- */
/* Upload reading and content validation                                       */
/* -------------------------------------------------------------------------- */

export interface UploadInput {
  buffer: Buffer;
  filename: string;
  declaredMime: string;
}

export interface StoredAttachment {
  filename: string;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

function isPayloadTooLarge(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if (!("statusCode" in error)) return false;
  return error.statusCode === 413;
}

async function loadMultipartFile(request: FastifyRequest) {
  try {
    return await request.file();
  } catch (error) {
    if (isPayloadTooLarge(error)) {
      throw payloadTooLarge("The uploaded file exceeds the size limit");
    }
    throw error;
  }
}

export async function readUploadedFile(
  request: FastifyRequest,
): Promise<UploadInput> {
  if (!request.isMultipart()) {
    throw badRequest(
      "Upload the file as multipart/form-data using the `file` field",
    );
  }

  const file = await loadMultipartFile(request);
  if (!file) throw badRequest("The upload is missing a file");

  let buffer: Buffer;
  try {
    buffer = await file.toBuffer();
  } catch (error) {
    if (isPayloadTooLarge(error)) {
      throw payloadTooLarge("The uploaded file exceeds the size limit");
    }
    throw error;
  }
  if (file.file.truncated) {
    throw payloadTooLarge("The uploaded file exceeds the size limit");
  }
  if (buffer.length === 0) throw badRequest("The uploaded file is empty");
  if (buffer.length > maxAttachmentBytes()) {
    throw payloadTooLarge("The uploaded file exceeds the size limit");
  }

  return {
    buffer,
    filename: file.filename || "attachment",
    declaredMime: file.mimetype || "",
  };
}

function startsWithBytes(buffer: Buffer, prefix: Buffer): boolean {
  return (
    buffer.length >= prefix.length &&
    buffer.subarray(0, prefix.length).equals(prefix)
  );
}

function asciiAt(buffer: Buffer, start: number, end: number): string {
  return buffer.subarray(start, end).toString("latin1");
}

interface DetectedType {
  mimeType: string;
  extension: string;
}

function detectMimeType(buffer: Buffer): DetectedType | null {
  if (startsWithBytes(buffer, Buffer.from("%PDF-"))) {
    return { mimeType: "application/pdf", extension: "pdf" };
  }
  if (
    startsWithBytes(
      buffer,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    )
  ) {
    return { mimeType: "image/png", extension: "png" };
  }
  if (startsWithBytes(buffer, Buffer.from([0xff, 0xd8, 0xff]))) {
    return { mimeType: "image/jpeg", extension: "jpg" };
  }
  const header = asciiAt(buffer, 0, 6);
  if (header === "GIF87a" || header === "GIF89a") {
    return { mimeType: "image/gif", extension: "gif" };
  }
  if (
    buffer.length >= 12 &&
    asciiAt(buffer, 0, 4) === "RIFF" &&
    asciiAt(buffer, 8, 12) === "WEBP"
  ) {
    return { mimeType: "image/webp", extension: "webp" };
  }
  if (buffer.length >= 12 && asciiAt(buffer, 4, 8) === "ftyp") {
    const brand = asciiAt(buffer, 8, 12).toLowerCase();
    if (HEIC_BRANDS[brand]) {
      return { mimeType: "image/heic", extension: "heic" };
    }
  }
  return null;
}

function normalizeDeclaredMime(raw: string): string {
  const base = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return MIME_ALIASES[base] ?? base;
}

function assertSafeContent(buffer: Buffer): void {
  for (const prefix of EXECUTABLE_PREFIXES) {
    if (startsWithBytes(buffer, prefix)) {
      throw badRequest("Executable files are not allowed");
    }
  }
  for (const marker of EICAR_MARKERS) {
    if (buffer.includes(marker)) {
      throw badRequest("That file was flagged by the antivirus scanner");
    }
  }
}

function assertDeclaredMime(declaredRaw: string, detected: string): void {
  const declared = normalizeDeclaredMime(declaredRaw);
  if (GENERIC_MIME_TYPES[declared]) return;
  if (!ALLOWED_MIME_TYPES[declared]) {
    throw badRequest(
      "Unsupported file type. Allowed types are PDF, JPEG, PNG, WebP, GIF and HEIC",
    );
  }
  if (declared !== detected) {
    throw badRequest("The file contents do not match its declared type");
  }
}

export function sanitizeFilename(raw: string): string {
  const base = raw.replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FILENAME_LENGTH);
  return cleaned || "attachment";
}

export function contentDisposition(filename: string): string {
  const safe = sanitizeFilename(filename);
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(safe).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function runConfiguredAntivirus(filePath: string): Promise<void> {
  const command = configuredAntivirusCommand();
  if (!command) return;

  const {
    promise,
    resolve: resolvePromise,
    reject: rejectPromise,
  } = Promise.withResolvers<void>();
  let settled = false;

  let child: ChildProcess;
  try {
    child = spawn(command, [filePath], {
      stdio: "ignore",
      shell: false,
      timeout: AV_TIMEOUT_MS,
    });
  } catch {
    rejectPromise(
      serviceUnavailable("Attachment antivirus scanning is unavailable"),
    );
    return promise;
  }

  child.once("error", () => {
    if (settled) return;
    settled = true;
    rejectPromise(
      serviceUnavailable("Attachment antivirus scanning is unavailable"),
    );
  });
  child.once("close", (code) => {
    if (settled) return;
    settled = true;
    if (code === 0) {
      resolvePromise();
      return;
    }
    if (code === 1) {
      rejectPromise(
        badRequest("That file was flagged by the antivirus scanner"),
      );
      return;
    }
    rejectPromise(
      serviceUnavailable("Attachment antivirus scanning is unavailable"),
    );
  });
  return promise;
}

export async function storeAttachment(input: {
  workspaceId: string;
  upload: UploadInput;
}): Promise<StoredAttachment> {
  const { workspaceId, upload } = input;
  const { buffer } = upload;
  if (buffer.length === 0) throw badRequest("The uploaded file is empty");
  if (buffer.length > maxAttachmentBytes()) {
    throw payloadTooLarge("The uploaded file exceeds the size limit");
  }

  assertSafeContent(buffer);
  const detected = detectMimeType(buffer);
  if (!detected) {
    throw badRequest(
      "Unsupported file type. Allowed types are PDF, JPEG, PNG, WebP, GIF and HEIC",
    );
  }
  assertDeclaredMime(upload.declaredMime, detected.mimeType);

  if (
    !STORAGE_SEGMENT.test(workspaceId) ||
    workspaceId === "." ||
    workspaceId === ".."
  ) {
    throw internalError("Invalid workspace for attachment storage");
  }
  const root = resolveAttachmentsDir();
  const workspaceDir = resolve(root, workspaceId);
  if (!workspaceDir.startsWith(`${root}${sep}`)) {
    throw internalError("Invalid attachment storage path");
  }
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 });

  const fileId = randomUUID();
  const finalName = `${fileId}.${detected.extension}`;
  const tempPath = resolve(workspaceDir, `.${fileId}.tmp`);
  const finalPath = resolve(workspaceDir, finalName);
  const storageKey = `${workspaceId}/${finalName}`;

  await writeFile(tempPath, buffer, { flag: "wx", mode: 0o600 });
  try {
    await runConfiguredAntivirus(tempPath);
    await rename(tempPath, finalPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }

  return {
    filename: sanitizeFilename(upload.filename),
    storageKey,
    mimeType: detected.mimeType,
    sizeBytes: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

/* -------------------------------------------------------------------------- */
/* API serialization                                                           */
/* -------------------------------------------------------------------------- */

export const attachmentInclude = {
  uploadedBy: { select: userSelect },
} satisfies Prisma.AttachmentInclude;

export type AttachmentRow = Prisma.AttachmentGetPayload<{
  include: typeof attachmentInclude;
}>;

export function toAttachment(row: AttachmentRow): Attachment {
  const download = createAttachmentDownloadUrl(row.workspaceId, row.id);
  return {
    id: row.id,
    entityType: row.expenseId ? "EXPENSE" : "JOB",
    entityId: row.expenseId ?? row.jobId ?? "",
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    uploadedBy: row.uploadedBy,
    createdAt: row.createdAt.toISOString(),
    downloadUrl: download.url,
    downloadExpiresAt: download.expiresAt,
  };
}
