import type { PublicUser } from "./entities.js";

export const ATTACHMENT_ENTITY_TYPES = ["EXPENSE", "JOB"] as const;
export type AttachmentEntityType = (typeof ATTACHMENT_ENTITY_TYPES)[number];

export const ATTACHMENT_MIME_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
] as const;
export type AttachmentMimeType = (typeof ATTACHMENT_MIME_TYPES)[number];

/** Must match the API's default limit; the server enforces its configured value. */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACHMENT_ACCEPT = ATTACHMENT_MIME_TYPES.join(",");

export interface Attachment {
  id: string;
  entityType: AttachmentEntityType;
  entityId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedBy: PublicUser | null;
  createdAt: string;
  /** Short-lived HMAC-signed link; expires at `downloadExpiresAt`. */
  downloadUrl: string;
  downloadExpiresAt: string;
}
