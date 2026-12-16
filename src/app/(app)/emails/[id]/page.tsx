import { redirect } from "next/navigation";
import { mailboxHref } from "@/components/mail/mailbox-scope";

// Old message links (and notifications) open the message in the mailbox.
export default async function EmailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ accountId?: string }>;
}) {
  const { id } = await params;
  const { accountId } = await searchParams;
  redirect(
    accountId
      ? mailboxHref({ folder: "INBOX" }, { messageId: id, accountId })
      : "/",
  );
}
