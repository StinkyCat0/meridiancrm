import { api } from "@meridian/api-client";
import { ATTACHMENT_ACCEPT, ATTACHMENT_MAX_BYTES } from "@meridian/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Paperclip, Trash2, Upload } from "lucide-react";
import { useRef, type ChangeEvent } from "react";
import { toast } from "sonner";
import { Button } from "../../components/ui/Button";
import { Skeleton } from "../../components/ui/Skeleton";
import { queryKeys } from "../../lib/query";
import { formatDateTime } from "../../lib/utils";
import { apiErrorMessage } from "../companies/lib";

export interface AttachmentPanelProps {
  entityType: "expense" | "job";
  entityId: string;
  canUpload?: boolean;
  canDelete?: boolean;
}

function fileSizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function AttachmentPanel({
  entityType,
  entityId,
  canUpload = false,
  canDelete = false,
}: AttachmentPanelProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const listKey = queryKeys.attachments.list(entityType, entityId);

  const listQuery = useQuery({
    queryKey: listKey,
    queryFn: () =>
      entityType === "expense"
        ? api.attachments.listForExpense(entityId)
        : api.attachments.listForJob(entityId),
  });

  const uploadMutation = useMutation({
    mutationFn: (file: File) =>
      entityType === "expense"
        ? api.attachments.uploadForExpense(entityId, file)
        : api.attachments.uploadForJob(entityId, file),
    onSuccess: () => {
      toast.success("Attachment uploaded");
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.attachments.all,
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: (attachmentId: string) =>
      entityType === "expense"
        ? api.attachments.deleteForExpense(entityId, attachmentId)
        : api.attachments.deleteForJob(entityId, attachmentId),
    onSuccess: () => {
      toast.success("Attachment deleted");
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.attachments.all,
      });
    },
    onError: (error) => toast.error(apiErrorMessage(error)),
  });

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) uploadMutation.mutate(file);
  }

  const attachments = listQuery.data ?? [];
  const maxMb = Math.round(ATTACHMENT_MAX_BYTES / (1024 * 1024));

  return (
    <div className="space-y-3">
      {canUpload ? (
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={fileInputRef}
            type="file"
            accept={ATTACHMENT_ACCEPT}
            className="hidden"
            onChange={handleFileChange}
            disabled={uploadMutation.isPending}
          />
          <Button
            size="sm"
            variant="secondary"
            onClick={() => fileInputRef.current?.click()}
            loading={uploadMutation.isPending}
          >
            {uploadMutation.isPending ? null : (
              <Upload className="size-3.5" aria-hidden="true" />
            )}
            Upload file
          </Button>
          <span className="text-xs text-muted">
            PDF or image, up to {maxMb} MB
          </span>
        </div>
      ) : null}

      {listQuery.isPending ? (
        <Skeleton className="h-14" />
      ) : listQuery.isError ? (
        <div className="rounded-card border border-danger/30 bg-danger/5 p-4 text-sm">
          <p className="font-medium text-danger">Could not load attachments.</p>
          <p className="mt-1 text-muted">{apiErrorMessage(listQuery.error)}</p>
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            onClick={() => void listQuery.refetch()}
          >
            Try again
          </Button>
        </div>
      ) : attachments.length === 0 ? (
        <p className="rounded-card border border-dashed border-border px-4 py-4 text-sm text-muted">
          No attachments yet.
        </p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-card border border-border">
          {attachments.map((attachment) => {
            const deleting =
              deleteMutation.isPending &&
              deleteMutation.variables === attachment.id;
            return (
              <li
                key={attachment.id}
                className="flex items-center justify-between gap-3 px-4 py-3"
              >
                <span className="min-w-0">
                  <a
                    href={attachment.downloadUrl}
                    download={attachment.filename}
                    className="inline-flex max-w-full items-center gap-1.5 text-sm font-medium text-fg transition-colors hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    title={`Download ${attachment.filename}`}
                  >
                    <Paperclip
                      className="size-3.5 shrink-0 text-muted"
                      aria-hidden="true"
                    />
                    <span className="truncate">{attachment.filename}</span>
                  </a>
                  <span className="mt-1 block text-xs text-muted">
                    {fileSizeLabel(attachment.sizeBytes)} ·{" "}
                    {formatDateTime(attachment.createdAt)}
                    {attachment.uploadedBy
                      ? ` · ${attachment.uploadedBy.name}`
                      : ""}
                  </span>
                </span>
                {canDelete ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-danger hover:bg-danger/10 hover:text-danger"
                    aria-label={`Delete ${attachment.filename}`}
                    loading={deleting}
                    onClick={() => deleteMutation.mutate(attachment.id)}
                  >
                    {deleting ? null : (
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    )}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
