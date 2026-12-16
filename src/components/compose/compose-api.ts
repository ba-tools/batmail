import { MailApiError, suppressedAddresses } from "@/components/mail/mail-api";
import { apiFetch, csrfHeaders } from "@/platform/http/client-fetch";

export type DraftRecipientType = "TO" | "CC" | "BCC" | "REPLY_TO";

export type ComposeAttachment = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  state: "CHECKING" | "READY" | "REJECTED";
  rejectReason: string | null;
  clientUploadKey?: string | null;
};

export type DraftData = {
  id: string;
  accountId: string;
  revision: number;
  status: string;
  subject: string | null;
  textBody: string | null;
  /** Composer HTML, sanitized by the server. */
  htmlBody?: string | null;
  includeSignature?: boolean;
  recipients: Array<{ type: DraftRecipientType; address: string }>;
  attachments?: ComposeAttachment[];
};

export type ComposeMode = "new" | "reply" | "replyAll" | "forward";

async function call<T>(input: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(input, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init?.body && typeof init.body === "string"
        ? { "Content-Type": "application/json" }
        : {}),
      ...init?.headers,
    },
  });
  const body = (await response.json().catch(() => null)) as
    | (T & { error?: string })
    | null;
  if (!response.ok) {
    throw new MailApiError(
      response.status,
      typeof body?.error === "string" ? body.error : null,
      suppressedAddresses(body),
    );
  }
  return body as T;
}

export const composeApi = {
  create(input: {
    accountId: string;
    mode: ComposeMode;
    parentMessageId: string | null;
    clientIdempotencyKey: string;
    timeZone?: string;
  }) {
    return call<{ data: DraftData & { forwardSkipped?: number } }>("/api/drafts", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
  get(draftId: string) {
    return call<{ data: DraftData }>(`/api/drafts/${encodeURIComponent(draftId)}`);
  },
  save(
    draftId: string,
    input: {
      expectedRevision: number;
      accountId: string;
      subject: string;
      html: string;
      includeSignature: boolean;
      recipients: Array<{ type: DraftRecipientType; address: string }>;
    },
  ) {
    return call<{ data: DraftData }>(`/api/drafts/${encodeURIComponent(draftId)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },
  discard(draftId: string) {
    return call<{ success: true }>(`/api/drafts/${encodeURIComponent(draftId)}`, {
      method: "DELETE",
    });
  },
  send(draftId: string, expectedRevision: number) {
    return call<{ data: { messageId: string } }>(
      `/api/drafts/${encodeURIComponent(draftId)}/send`,
      { method: "POST", body: JSON.stringify({ expectedRevision }) },
    );
  },
  removeAttachment(draftId: string, attachmentId: string, expectedRevision: number) {
    return call<{ data: { revision: number } }>(
      `/api/drafts/${encodeURIComponent(draftId)}/attachments/${encodeURIComponent(attachmentId)}?expectedRevision=${expectedRevision}`,
      { method: "DELETE" },
    );
  },
  /**
   * Uploads one file with progress. `uploadKey` stays the same on every retry
   * of this upload, so the server stores it once.
   */
  upload(
    draftId: string,
    file: File,
    upload: { key: string; expectedRevision: number },
    onProgress: (fraction: number) => void,
  ): Promise<{ revision: number; attachments: ComposeAttachment[]; replayed: boolean }> {
    return new Promise((resolve, reject) => {
      const form = new FormData();
      form.append("attachment", file, file.name);
      form.append("expectedRevision", String(upload.expectedRevision));
      form.append("uploadKey", upload.key);
      const request = new XMLHttpRequest();
      request.open("POST", `/api/drafts/${encodeURIComponent(draftId)}/attachments`);
      for (const [name, value] of Object.entries(csrfHeaders())) request.setRequestHeader(name, value);
      request.responseType = "json";
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded / event.total);
      };
      request.onload = () => {
        const body = request.response as
          | {
              data?: { revision: number; attachments: ComposeAttachment[]; replayed: boolean };
              error?: string;
            }
          | null;
        if (request.status >= 200 && request.status < 300 && body?.data) {
          resolve(body.data);
        } else {
          reject(new MailApiError(request.status, body?.error ?? null));
        }
      };
      request.onerror = () => reject(new TypeError("NETWORK"));
      request.send(form);
    });
  },
};

/** Text body as HTML, escaped, line breaks kept. */
