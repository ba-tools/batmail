// The demo's made-up install: three domains, four addresses and their mail.
// Everything here is example data (example.com, example.org, example.net).
// The demo changes it in memory only; a reload starts again from here.

import type { MailFolder } from "@/components/mail/types";

export type Account = {
  id: string;
  emailAddress: string;
  displayName: string;
  domainId: string;
  signatureHtml: string | null;
  createdAt: string;
};

export type Domain = { id: string; name: string; createdAt: string };

export type Attachment = {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
};

export type Message = {
  id: string;
  threadId: string;
  accountId: string;
  /** Who wrote it; null when the address itself sent it. */
  from: string | null;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  at: string;
  folder: Exclude<MailFolder, "STARRED">;
  /** Where Trash or Spam puts it back. */
  previousFolder: Exclude<MailFolder, "STARRED"> | null;
  isRead: boolean;
  isStarred: boolean;
  labels: string[];
  attachments: Attachment[];
  spam: { score: number; reasons: string[]; verdict: string | null } | null;
};

export type Draft = {
  id: string;
  accountId: string;
  threadId: string | null;
  parentMessageId: string | null;
  subject: string | null;
  html: string | null;
  text: string | null;
  recipients: Array<{
    type: "TO" | "CC" | "BCC" | "REPLY_TO";
    address: string;
  }>;
  revision: number;
  includeSignature: boolean;
  updatedAt: string;
};

/** Each kind of thing gets its own hex digit, so ids are valid UUIDs. */
const GROUPS: Record<string, string> = {
  d: "d",
  a: "a",
  t: "b",
  m: "c",
  r: "e",
  f: "f",
  l: "1",
  u: "2",
  s: "3",
  k: "4",
};
const id = (group: string, number: number) =>
  `0198a000-de00-7000-8000-${GROUPS[group] ?? "9"}${String(number).padStart(11, "0")}`;

/** The moment the demo's times count back from: when the page was opened. */
let clock = Date.now();
/** Minutes before that, as an ISO time. */
export const ago = (minutes: number) => new Date(clock - minutes * 60_000).toISOString();
export const HOUR = 60;
export const DAY = 24 * HOUR;

export const domains: Domain[] = [];
export const accounts: Account[] = [];
export const messages: Message[] = [];
export const drafts: Draft[] = [];

let messageNumber = 0;
let threadNumber = 0;

function build() {
  const newDomains: Domain[] = [
    { id: id("d", 1), name: "example.com", createdAt: ago(90 * DAY) },
    { id: id("d", 2), name: "shop.example.com", createdAt: ago(60 * DAY) },
    { id: id("d", 3), name: "example.org", createdAt: ago(30 * DAY) },
  ];
  const [studio, shop, personal] = newDomains as [Domain, Domain, Domain];

  const newAccounts: Account[] = [
    {
      id: id("a", 1),
      emailAddress: "hello@example.com",
      displayName: "Juniper Studio",
      domainId: studio.id,
      signatureHtml: "<p>Juniper Studio · Prints and small books</p>",
      createdAt: ago(90 * DAY),
    },
    {
      id: id("a", 2),
      emailAddress: "press@example.com",
      displayName: "Juniper Press",
      domainId: studio.id,
      signatureHtml: null,
      createdAt: ago(80 * DAY),
    },
    {
      id: id("a", 3),
      emailAddress: "orders@shop.example.com",
      displayName: "Juniper Orders",
      domainId: shop.id,
      signatureHtml: null,
      createdAt: ago(60 * DAY),
    },
    {
      id: id("a", 4),
      emailAddress: "sam@example.org",
      displayName: "Sam Rivera",
      domainId: personal.id,
      signatureHtml: null,
      createdAt: ago(30 * DAY),
    },
  ];
  const [hello, press, orders, sam] = newAccounts as [Account, Account, Account, Account];
  messageNumber = 0;
  threadNumber = 0;

  type Entry = Partial<Omit<Message, "id" | "threadId" | "accountId" | "to">> & {
    account: Account;
    /** For mail the address sent. */
    to?: string;
    minutesAgo: number;
  };

  function thread(...entries: Entry[]): Message[] {
    const threadId = id("t", (threadNumber += 1));
    return entries.map(({ account, to, minutesAgo, ...rest }) => ({
      id: id("m", (messageNumber += 1)),
      threadId,
      accountId: account.id,
      from: null,
      to: to ? [to] : [account.emailAddress],
      cc: [],
      subject: "",
      text: "",
      at: ago(minutesAgo),
      folder: rest.from === null || rest.from === undefined ? "SENT" : "INBOX",
      previousFolder: null,
      isRead: true,
      isStarred: false,
      labels: [],
      attachments: [],
      spam: null,
      ...rest,
    }));
  }

  const maya = "Maya Okafor <maya@example.net>";
  const tomas = "Tomás Vidal <tomas@example.net>";

  const newMessages: Message[] = [
    ...thread(
      {
        account: hello,
        from: maya,
        subject: "Spring catalogue",
        text: "Hi!\n\nWe'd love your help with the spring catalogue again. Is there room in April?\n\nMaya",
        minutesAgo: 2 * DAY + 5 * HOUR,
        labels: ["Clients"],
      },
      {
        account: hello,
        to: maya,
        subject: "Re: Spring catalogue",
        text: "Hi Maya,\n\nApril works well. I've kept the second week free for you.\n\nCould you send the product list when it's ready?\n\nJuniper Studio",
        minutesAgo: DAY + 3 * HOUR,
        labels: ["Clients"],
      },
      {
        account: hello,
        from: maya,
        subject: "Re: Spring catalogue",
        text: "That's perfect, thank you.\n\nThe product list is ready: 24 pages, with photos for all but three items. We'll have those by Friday.\n\nTwo small things:\n\n  1. Could the cover stay close to last year's?\n  2. We'd like 500 printed copies. Can you suggest a paper?\n\nHappy to talk it through tomorrow if that's easier.\n\nMaya",
        minutesAgo: 32,
        isRead: false,
        isStarred: true,
        labels: ["Clients"],
      },
    ),
    ...thread({
      account: orders,
      from: "Leo Brandt <leo@example.net>",
      subject: "Order 1042: a change of address",
      text: "Hello,\n\nCould you send order 1042 to our new studio instead? The address is in the attached note.\n\nThanks a lot,\nLeo",
      minutesAgo: 1 * HOUR + 10,
      isRead: false,
      labels: ["Orders"],
      attachments: [
        {
          id: "new-studio-address.txt",
          filename: "new-studio-address.txt",
          contentType: "text/plain",
          sizeBytes: 98,
        },
      ],
    }),
    ...thread({
      account: hello,
      from: "Priya Nair <priya@example.net>",
      subject: "Photos from the workshop",
      text: "The whole set is up in the shared folder. My favourites are near the end: the ink drying on the line.\n\nPriya",
      minutesAgo: 3 * HOUR,
      isRead: false,
    }),
    ...thread({
      account: press,
      from: "Dana Wells <dana@example.net>",
      subject: "Interview for the spring issue",
      text: "Hi there,\n\nI'm writing a piece on small print studios for the spring issue. Would you have half an hour next week for a short interview?\n\nBest,\nDana Wells",
      minutesAgo: 5 * HOUR,
      isRead: false,
    }),
    ...thread(
      {
        account: sam,
        from: tomas,
        subject: "Lunch on Friday?",
        text: "There's a new place by the river. One o'clock?",
        minutesAgo: DAY + 6 * HOUR,
      },
      {
        account: sam,
        to: tomas,
        subject: "Re: Lunch on Friday?",
        text: "One is great. See you there.",
        minutesAgo: DAY + 5 * HOUR,
      },
    ),
    ...thread({
      account: hello,
      from: "Paper & Press <print@example.net>",
      subject: "Your quote for 500 copies",
      text: "Hello,\n\nPlease find the quote attached: uncoated 120 gsm, stitched, delivered within eight working days.\n\nKind regards,\nPaper & Press",
      minutesAgo: DAY + 2 * HOUR,
      labels: ["Print"],
      attachments: [
        {
          id: "quote-500-copies.pdf",
          filename: "quote-500-copies.pdf",
          contentType: "application/pdf",
          sizeBytes: 1_412,
        },
      ],
    }),
    ...thread({
      account: orders,
      from: "Ines Laurent <ines@example.net>",
      subject: "It arrived, and it's lovely",
      text: "Thank you for wrapping it so carefully. The prints look even better in person.\n\nInes",
      minutesAgo: 2 * DAY,
      labels: ["Orders"],
    }),
    ...thread(
      {
        account: orders,
        from: "Kai Moreno <kai@example.net>",
        subject: "Return for order 1038",
        text: "Hi, one of the frames arrived with a cracked corner. Could I send it back?",
        minutesAgo: 3 * DAY,
        labels: ["Orders"],
      },
      {
        account: orders,
        to: "Kai Moreno <kai@example.net>",
        subject: "Re: Return for order 1038",
        text: "So sorry about that, Kai. No need to send it back: a new frame is on its way today.",
        minutesAgo: 3 * DAY - 2 * HOUR,
        labels: ["Orders"],
      },
    ),
    ...thread({
      account: sam,
      from: "Ana Petrova <ana@example.net>",
      subject: "Book club on Thursday",
      text: "We're at mine this time. Bring the book, I'll make soup.",
      minutesAgo: 4 * DAY,
    }),
    ...thread({
      account: orders,
      to: "Wholesale at Corner Shop <buying@example.net>",
      subject: "Wholesale delivery times",
      text: "Hello,\n\nOrders placed by Tuesday leave the studio on Thursday. Larger orders may take a week.\n\nJuniper Orders",
      minutesAgo: 5 * DAY,
    }),
    ...thread({
      account: hello,
      from: "Studio Supplies <billing@example.net>",
      subject: "Invoice INV-2207",
      text: "Your invoice for December is ready. Total: 186.40. Thank you for your order.",
      minutesAgo: 6 * DAY,
      folder: "ARCHIVE",
      labels: ["Invoices"],
    }),
    ...thread({
      account: sam,
      from: "Riverside Market <news@example.net>",
      subject: "Market dates for the new year",
      text: "The market is back on the first Saturday of every month, from nine until two.",
      minutesAgo: 8 * DAY,
      folder: "ARCHIVE",
    }),
    ...thread({
      account: hello,
      from: "Prize Desk <winner@example.net>",
      subject: "You have been selected!!!",
      text: "Claim your reward now by confirming your account details at the link below.",
      minutesAgo: 9 * HOUR,
      folder: "SPAM",
      previousFolder: "INBOX",
      isRead: false,
      spam: {
        score: 9.2,
        reasons: ["LINK_MISMATCH", "URGENT_LANGUAGE"],
        verdict: "spam",
      },
    }),
    ...thread({
      account: press,
      from: "Old Mill Print <proofs@example.net>",
      subject: "Proof, version 1",
      text: "Here's the first proof. Version 2 follows tomorrow.",
      minutesAgo: 7 * DAY,
      folder: "TRASH",
      previousFolder: "INBOX",
    }),
  ];

  const newDrafts: Draft[] = [
    {
      id: id("r", 1),
      accountId: hello.id,
      threadId: null,
      parentMessageId: null,
      subject: "Paper samples",
      html: "<p>Hi Maya,</p><p>I'll bring three paper samples tomorrow so we can choose together.</p>",
      text: "Hi Maya,\n\nI'll bring three paper samples tomorrow so we can choose together.",
      recipients: [{ type: "TO", address: "maya@example.net" }],
      revision: 1,
      includeSignature: true,
      updatedAt: ago(20),
    },
  ];

  return { newDomains, newAccounts, newMessages, newDrafts };
}

const refill = <T>(list: T[], items: T[]) => list.splice(0, list.length, ...items);

/** A new id for something made in the demo. */
let made = 0;
export const newId = (group: string) => id(group, 900 + (made += 1));

/**
 * Starts the demo's world afresh, its times counted back from `at`. The page
 * starts it on load; the README's pictures pass a fixed time.
 */
export function resetWorld(at: Date = new Date()) {
  clock = at.getTime();
  made = 0;
  const built = build();
  refill(domains, built.newDomains);
  refill(accounts, built.newAccounts);
  refill(messages, built.newMessages);
  refill(drafts, built.newDrafts);
}

export function accountById(accountId: string) {
  return accounts.find((account) => account.id === accountId) ?? null;
}

export function domainOf(account: Account) {
  return domains.find((domain) => domain.id === account.domainId)!;
}

/** Now, for things made in the demo. */
export const now = () => new Date(Math.max(Date.now(), clock)).toISOString();

resetWorld();
