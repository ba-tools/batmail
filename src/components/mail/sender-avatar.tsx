import { memo } from "react";
import { cn } from "@/lib/utils";
import { mailboxInitials, parseMailbox } from "@/modules/mailbox/domain/mailbox-address";

const TONES = 6;

/** The same person always gets the same of the six avatar tints. */
export function avatarTone(mailbox: string): number {
  const key = parseMailbox(mailbox).address.toLowerCase();
  let hash = 0;
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) | 0;
  }
  return (Math.abs(hash) % TONES) + 1;
}

/** A person's initials on their tint. Decorative: the name is always written beside it. */
export const SenderAvatar = memo(function SenderAvatar({
  mailbox,
  className,
}: {
  /** "Name <address>" or a bare address. */
  mailbox: string;
  className?: string;
}) {
  const tone = avatarTone(mailbox);
  return (
    <span
      aria-hidden="true"
      data-slot="sender-avatar"
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center rounded-full text-[0.8125rem] font-semibold tracking-tight select-none",
        className,
      )}
      style={{ backgroundColor: `var(--avatar-${tone}-bg)`, color: `var(--avatar-${tone}-fg)` }}
    >
      {mailboxInitials(mailbox)}
    </span>
  );
});
