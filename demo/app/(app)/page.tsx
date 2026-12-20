import { Suspense } from "react";
import { Mailbox } from "@/components/mail/mailbox";

export default function MailboxPage() {
  return (
    <Suspense>
      <Mailbox />
    </Suspense>
  );
}
