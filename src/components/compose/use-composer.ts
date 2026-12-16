"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MailApiError } from "@/components/mail/mail-api";
import { textToComposedHtml } from "@/modules/mail-content/domain/plain-text-html";
import {
  composeApi,
  type ComposeAttachment,
  type ComposeMode,
  type DraftData,
  type DraftRecipientType,
} from "@/components/compose/compose-api";
import { parseMailbox } from "@/modules/mailbox/domain/mailbox-address";

// Limits as Mailflare, checked here first for a quick answer;
// the server enforces them.
export const MAX_FILES = 10;
export const MAX_FILE_BYTES = 25_000_000;
export const MAX_TOTAL_BYTES = 25_000_000;

const AUTOSAVE_MS = 800;
const CHECK_POLL_MS = 2_500;

export type ComposeInit = {
  draftId?: string | null;
  mode?: ComposeMode;
  parentMessageId?: string | null;
  accountId?: string | null;
};

export type SaveState = "idle" | "saving" | "saved" | "unsaved" | "conflict" | "error";

export type UploadProgress = { key: string; filename: string; fraction: number };

/**
 * An upload whose outcome wasn't confirmed: retrying reuses its key and the
 * revision it was first attempted at.
 */
export type FailedUpload = { key: string; file: File; expectedRevision: number };

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export type ComposeProblem =
  | "missing"
  | "startFailed"
  | "tooManyFiles"
  | "fileTooLarge"
  | "filesTooLarge"
  | "uploadFailed"
  | "removeFailed"
  | "forwardSkipped";

const EMAIL = /^[^@\s<>]+@[^@\s<>]+\.[^@\s<>]+$/;

export function recipientIsValid(value: string): boolean {
  return EMAIL.test(parseMailbox(value).address);
}

function recipientsOf(draft: DraftData, type: DraftRecipientType) {
  return draft.recipients
    .filter((recipient) => recipient.type === type)
    .map((recipient) => recipient.address);
}

type Fields = {
  accountId: string | null;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  /** Composer HTML. */
  body: string;
  includeSignature: boolean;
};

const snapshotOf = (fields: Fields) => JSON.stringify(fields);

/**
 * One composer's draft: creation, autosave with compare-and-swap revisions,
 * conflict handling, files and sending. Every server change runs through one
 * queue so the revision each request expects is always the latest.
 */
export function useComposer(init: ComposeInit, defaultAccountId: string | null) {
  const [phase, setPhase] = useState<"starting" | "chooseFrom" | "ready" | "failed">(
    init.draftId ? "starting" : init.accountId || defaultAccountId ? "starting" : "chooseFrom",
  );
  const [problem, setProblem] = useState<ComposeProblem | null>(null);
  const [draftId, setDraftId] = useState<string | null>(init.draftId ?? null);
  const [fields, setFields] = useState<Fields>({
    accountId: init.accountId ?? defaultAccountId,
    to: [],
    cc: [],
    bcc: [],
    subject: "",
    body: "",
    includeSignature: true,
  });
  const [attachments, setAttachments] = useState<ComposeAttachment[]>([]);
  const [uploads, setUploads] = useState<UploadProgress[]>([]);
  const [failedUploads, setFailedUploads] = useState<FailedUpload[]>([]);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const revision = useRef(0);
  const lastSaved = useRef<string | null>(null);
  const fieldsRef = useRef(fields);
  const draftRef = useRef(draftId);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  // One per window, so a retried create can't make a second draft.
  const [idempotencyKey] = useState(() =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`,
  );
  useEffect(() => {
    fieldsRef.current = fields;
    draftRef.current = draftId;
  });

  /** Runs server changes one after another. */
  const run = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(work, work);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const adopt = useCallback((draft: DraftData) => {
    const next: Fields = {
      accountId: draft.accountId,
      to: recipientsOf(draft, "TO"),
      cc: recipientsOf(draft, "CC"),
      bcc: recipientsOf(draft, "BCC"),
      subject: draft.subject ?? "",
      body: draft.htmlBody ?? textToComposedHtml(draft.textBody ?? ""),
      includeSignature: draft.includeSignature ?? true,
    };
    revision.current = draft.revision;
    lastSaved.current = snapshotOf(next);
    fieldsRef.current = next;
    setFields(next);
    setDraftId(draft.id);
    draftRef.current = draft.id;
    if (draft.attachments) setAttachments(draft.attachments);
    setSaveState("saved");
    setPhase("ready");
  }, []);

  const createWith = useCallback(
    async (accountId: string) => {
      setPhase("starting");
      try {
        const created = await composeApi.create({
          accountId,
          mode: init.mode ?? "new",
          parentMessageId: init.parentMessageId ?? null,
          clientIdempotencyKey: idempotencyKey,
          // A reply or forward quotes the original's date in the reader's time zone.
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || undefined,
        });
        adopt({ ...created.data, attachments: created.data.attachments ?? [] });
        if ((created.data.forwardSkipped ?? 0) > 0) setProblem("forwardSkipped");
      } catch {
        setPhase("failed");
        setProblem("startFailed");
      }
    },
    [adopt, idempotencyKey, init.mode, init.parentMessageId],
  );

  // Start: open an existing draft, or create one once the sender is known.
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (init.draftId) {
      composeApi
        .get(init.draftId)
        .then((body) => {
          if (body.data.status !== "ACTIVE") throw new MailApiError(404, "DRAFT_NOT_FOUND");
          adopt(body.data);
        })
        .catch(() => {
          setPhase("failed");
          setProblem("missing");
        });
      return;
    }
    const accountId = init.accountId ?? defaultAccountId;
    // Creating the draft on the server is the external system here.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (accountId) void createWith(accountId);
  }, [adopt, createWith, defaultAccountId, init.accountId, init.draftId]);

  const save = useCallback(async () => {
    const id = draftRef.current;
    const current = fieldsRef.current;
    if (!id || !current.accountId) return true;
    const snapshot = snapshotOf(current);
    if (snapshot === lastSaved.current) return true;
    setSaveState("saving");
    const recipients = (["TO", "CC", "BCC"] as const).flatMap((type) =>
      (type === "TO" ? current.to : type === "CC" ? current.cc : current.bcc)
        .filter(recipientIsValid)
        .map((value) => ({ type, address: parseMailbox(value).address })),
    );
    try {
      const saved = await composeApi.save(id, {
        expectedRevision: revision.current,
        accountId: current.accountId,
        subject: current.subject,
        html: current.body,
        includeSignature: current.includeSignature,
        recipients,
      });
      revision.current = saved.data.revision;
      lastSaved.current = snapshot;
      // "Saved" only once the server has this exact version.
      setSaveState(snapshotOf(fieldsRef.current) === snapshot ? "saved" : "unsaved");
      return true;
    } catch (error) {
      setSaveState(error instanceof MailApiError && error.status === 409 ? "conflict" : "error");
      return false;
    }
  }, []);

  // Autosave shortly after typing stops.
  useEffect(() => {
    if (phase !== "ready" || saveState === "conflict") return;
    if (snapshotOf(fields) === lastSaved.current) return;
    setSaveState((state) => (state === "saving" ? state : "unsaved"));
    const timer = window.setTimeout(() => void run(save), AUTOSAVE_MS);
    return () => window.clearTimeout(timer);
  }, [fields, phase, run, save, saveState]);

  // Files being checked: ask again until each is ready or refused.
  const checking = attachments.some((attachment) => attachment.state === "CHECKING");
  useEffect(() => {
    if (!checking || !draftId) return;
    const timer = window.setInterval(() => {
      composeApi
        .get(draftId)
        .then((body) => setAttachments(body.data.attachments ?? []))
        .catch(() => undefined);
    }, CHECK_POLL_MS);
    return () => window.clearInterval(timer);
  }, [checking, draftId]);

  const update = useCallback((patch: Partial<Fields>) => {
    setFields((current) => ({ ...current, ...patch }));
  }, []);

  const chooseFrom = useCallback(
    (accountId: string) => {
      if (!draftRef.current) {
        update({ accountId });
        void createWith(accountId);
      } else {
        update({ accountId });
      }
    },
    [createWith, update],
  );

  /** The other tab's version wins; local edits are dropped. */
  const loadTheirs = useCallback(async () => {
    const id = draftRef.current;
    if (!id) return;
    await run(async () => {
      const body = await composeApi.get(id);
      adopt(body.data);
      // Uploads the server shows as stored are resolved.
      const stored = new Set((body.data.attachments ?? []).map((attachment) => attachment.clientUploadKey));
      setFailedUploads((current) => current.filter((failed) => !stored.has(failed.key)));
    });
  }, [adopt, run]);

  /** This window's version wins; it is saved over the newer one. */
  const keepMine = useCallback(async () => {
    const id = draftRef.current;
    if (!id) return;
    await run(async () => {
      const body = await composeApi.get(id);
      revision.current = body.data.revision;
      setAttachments(body.data.attachments ?? []);
      const stored = new Set((body.data.attachments ?? []).map((attachment) => attachment.clientUploadKey));
      setFailedUploads((current) => current.filter((failed) => !stored.has(failed.key)));
      lastSaved.current = null;
      setSaveState("unsaved");
      await save();
    });
  }, [run, save]);

  /**
   * After a change to the draft, adopt the server's new revision only if it is
   * exactly the next one: anything more means another tab changed the draft,
   * and this window's fields may be stale.
   */
  const adoptRevisionAfter = useCallback((expected: number, next: number) => {
    if (next === expected + 1) {
      revision.current = next;
      return true;
    }
    setSaveState("conflict");
    return false;
  }, []);

  /**
   * A replayed or recovered upload reports the draft's current revision, not
   * the one its own upload made. Adopt it only when this window still holds
   * the revision the upload was first attempted at and the server is exactly
   * one ahead; when the window already holds it, there is nothing to adopt;
   * anything else means another tab changed the draft.
   */
  const reconcileRevision = useCallback((attemptedAt: number, serverRevision: number) => {
    if (serverRevision === revision.current) return true;
    if (revision.current === attemptedAt && serverRevision === attemptedAt + 1) {
      revision.current = serverRevision;
      return true;
    }
    setSaveState("conflict");
    return false;
  }, []);

  const uploadOne = useCallback(
    async (file: File, key: string, attemptedAt?: number) => {
      const id = draftRef.current;
      if (!id) return;
      setFailedUploads((current) => current.filter((failed) => failed.key !== key));
      setUploads((current) => [...current, { key, filename: file.name, fraction: 0 }]);
      let expected = attemptedAt ?? revision.current;
      try {
        await run(async () => {
          expected = attemptedAt ?? revision.current;
          const result = await composeApi.upload(id, file, { key, expectedRevision: expected }, (fraction) =>
            setUploads((current) =>
              current.map((upload) => (upload.key === key ? { ...upload, fraction } : upload)),
            ),
          );
          setAttachments((current) => [
            ...current.filter((attachment) => !result.attachments.some((added) => added.id === attachment.id)),
            ...result.attachments,
          ]);
          if (result.replayed) reconcileRevision(expected, result.revision);
          // A fresh upload was checked against `expected` under the draft lock.
          else adoptRevisionAfter(expected, result.revision);
        });
      } catch (error) {
        const code = error instanceof MailApiError ? error.code : null;
        if (code === "DRAFT_REVISION_CONFLICT") {
          setSaveState("conflict");
        } else if (code === "TOO_MANY_ATTACHMENTS") {
          setProblem("tooManyFiles");
        } else if (code === "ATTACHMENT_TOO_LARGE") {
          setProblem("fileTooLarge");
        } else if (code === "ATTACHMENTS_TOO_LARGE") {
          setProblem("filesTooLarge");
        } else if (error instanceof MailApiError && error.status < 500 && code !== "UPLOAD_UNCONFIRMED") {
          setProblem("uploadFailed");
        } else {
          // No answer, or an unconfirmed one: the file may be stored. Ask the
          // server before allowing anything else.
          try {
            const body = await composeApi.get(id);
            const stored = (body.data.attachments ?? []).find((attachment) => attachment.clientUploadKey === key);
            if (stored) {
              setAttachments(body.data.attachments ?? []);
              reconcileRevision(expected, body.data.revision);
            } else {
              setFailedUploads((current) => [...current, { key, file, expectedRevision: expected }]);
              setProblem("uploadFailed");
            }
          } catch {
            setFailedUploads((current) => [...current, { key, file, expectedRevision: expected }]);
            setProblem("uploadFailed");
          }
        }
      } finally {
        setUploads((current) => current.filter((upload) => upload.key !== key));
      }
    },
    [adoptRevisionAfter, reconcileRevision, run],
  );

  const addFiles = useCallback(
    async (files: File[]) => {
      if (!draftRef.current || files.length === 0) return;
      const live = attachments.filter((attachment) => attachment.state !== "REJECTED");
      if (live.length + files.length > MAX_FILES) return setProblem("tooManyFiles");
      if (files.some((file) => file.size > MAX_FILE_BYTES)) return setProblem("fileTooLarge");
      const total =
        live.reduce((sum, attachment) => sum + attachment.sizeBytes, 0) +
        files.reduce((sum, file) => sum + file.size, 0);
      if (total > MAX_TOTAL_BYTES) return setProblem("filesTooLarge");
      setProblem(null);
      // One request per file, each with its own key.
      for (const file of files) await uploadOne(file, newKey());
    },
    [attachments, uploadOne],
  );

  /** Tries an unconfirmed upload again with the same key, so it is stored once. */
  const retryUpload = useCallback(
    (failed: FailedUpload) => {
      setProblem(null);
      void uploadOne(failed.file, failed.key, failed.expectedRevision);
    },
    [uploadOne],
  );

  const removeFile = useCallback(
    async (attachmentId: string) => {
      const id = draftRef.current;
      if (!id) return;
      try {
        await run(async () => {
          const expected = revision.current;
          const result = await composeApi.removeAttachment(id, attachmentId, expected);
          setAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
          adoptRevisionAfter(expected, result.data.revision);
        });
      } catch (error) {
        if (error instanceof MailApiError && error.code === "DRAFT_REVISION_CONFLICT") {
          setSaveState("conflict");
        } else {
          setProblem("removeFailed");
        }
      }
    },
    [adoptRevisionAfter, run],
  );

  /** Saves anything pending; true when the server has the latest version. */
  const flush = useCallback(() => run(save), [run, save]);

  const send = useCallback(async () => {
    const id = draftRef.current;
    if (!id) throw new MailApiError(404, "DRAFT_NOT_FOUND");
    if (!(await flush())) throw new MailApiError(409, "NOT_SAVED");
    try {
      return await run(() => composeApi.send(id, revision.current));
    } catch (error) {
      if (error instanceof MailApiError && error.code === "DRAFT_REVISION_CONFLICT") {
        setSaveState("conflict");
      }
      throw error;
    }
  }, [flush, run]);

  const discard = useCallback(async () => {
    const id = draftRef.current;
    if (!id) return;
    await run(() => composeApi.discard(id));
  }, [run]);

  const invalidRecipients = useMemo(
    () => [...fields.to, ...fields.cc, ...fields.bcc].filter((value) => !recipientIsValid(value)),
    [fields.bcc, fields.cc, fields.to],
  );
  const filesReady = attachments.every((attachment) => attachment.state === "READY");

  return {
    phase,
    problem,
    clearProblem: () => setProblem(null),
    draftId,
    fields,
    update,
    chooseFrom,
    attachments,
    uploads,
    failedUploads,
    retryUpload,
    addFiles,
    removeFile,
    saveState,
    retrySave: () => void run(save),
    loadTheirs,
    keepMine,
    flush,
    send,
    discard,
    invalidRecipients,
    canSend:
      phase === "ready" &&
      Boolean(fields.accountId) &&
      fields.to.length + fields.cc.length + fields.bcc.length > 0 &&
      invalidRecipients.length === 0 &&
      filesReady &&
      uploads.length === 0 &&
      failedUploads.length === 0 &&
      saveState !== "conflict",
    filesWaiting: !filesReady || uploads.length > 0,
  };
}
