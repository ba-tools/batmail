"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extensions/placeholder";
import {
  Bold,
  Italic,
  Link2,
  List,
  ListOrdered,
  RemoveFormatting,
  Strikethrough,
  TextQuote,
  Underline,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/**
 * The editor's formatting is exactly what the server keeps
 * (`sanitizeComposedHtml`): paragraphs, bold, italic, underline,
 * strikethrough, links, lists, quotes and inline code. No headings, images or
 * colours: mail that reads well everywhere.
 */
function extensions(placeholder?: string) {
  return [
    StarterKit.configure({
      heading: false,
      codeBlock: false,
      horizontalRule: false,
      // No empty paragraph forced onto the end of every message.
      trailingNode: false,
      link: {
        openOnClick: false,
        autolink: true,
        linkOnPaste: true,
        defaultProtocol: "https",
        protocols: ["mailto"],
        HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
      },
    }),
    ...(placeholder ? [Placeholder.configure({ placeholder })] : []),
  ];
}

const EDITOR_CLASS =
  "bat-rich-text min-h-full px-3 py-3 text-sm leading-relaxed outline-none " +
  "[&_p]:my-0 [&_ul]:my-1 [&_ul]:list-disc [&_ul]:ps-6 [&_ol]:my-1 [&_ol]:list-decimal [&_ol]:ps-6 " +
  "[&_blockquote]:my-1 [&_blockquote]:border-s-2 [&_blockquote]:ps-3 [&_blockquote]:text-muted-foreground " +
  "[&_a]:text-primary [&_a]:underline [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono " +
  "[&_.is-editor-empty:first-child::before]:pointer-events-none [&_.is-editor-empty:first-child::before]:float-start " +
  "[&_.is-editor-empty:first-child::before]:h-0 [&_.is-editor-empty:first-child::before]:text-muted-foreground " +
  "[&_.is-editor-empty:first-child::before]:content-[attr(data-placeholder)]";

/** A link the editor accepts: web or mail, with https:// assumed. */
export function normalizeLink(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^mailto:[^\s@]+@[^\s@]+$/i.test(trimmed)) return trimmed;
  if (/^[^\s@:/]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return `mailto:${trimmed}`;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function RichTextEditor({
  value,
  onChange,
  label,
  placeholder,
  autoFocus,
  className,
  editorClassName,
}: {
  /** HTML. A change from outside (another tab's version) replaces the content. */
  value: string;
  onChange: (html: string) => void;
  label: string;
  placeholder?: string;
  autoFocus?: boolean;
  className?: string;
  editorClassName?: string;
}) {
  const emitted = useRef(value);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  });
  const editor = useEditor({
    extensions: extensions(placeholder),
    content: value,
    immediatelyRender: false,
    autofocus: autoFocus ? "start" : false,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        class: cn(EDITOR_CLASS, editorClassName),
      },
    },
    onUpdate: ({ editor: current }) => {
      const html = current.isEmpty ? "" : current.getHTML();
      emitted.current = html;
      onChangeRef.current(html);
    },
  });

  useEffect(() => {
    if (!editor || value === emitted.current) return;
    emitted.current = value;
    editor.commands.setContent(value, { emitUpdate: false });
  }, [editor, value]);

  return (
    <div className={cn("flex min-h-0 flex-col", className)}>
      {/* Mounted with the editor: it reads the state it is given first. */}
      {editor ? <FormattingToolbar editor={editor} /> : <div className="h-9 shrink-0 border-b" aria-hidden="true" />}
      <EditorContent editor={editor} className="min-h-0 flex-1 overflow-y-auto" />
    </div>
  );
}

/** Read-only rendering of composer HTML (a signature preview). */
export function RichTextView({ html, label, className }: { html: string; label: string; className?: string }) {
  const editor = useEditor({
    extensions: extensions(),
    content: html,
    editable: false,
    immediatelyRender: false,
    editorProps: {
      attributes: { "aria-label": label, class: cn(EDITOR_CLASS, "px-0 py-0", className) },
    },
  });
  useEffect(() => {
    editor?.commands.setContent(html, { emitUpdate: false });
  }, [editor, html]);
  return <EditorContent editor={editor} />;
}

function FormattingToolbar({ editor }: { editor: Editor }) {
  const t = useTranslations("compose.format");
  const [linking, setLinking] = useState(false);
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive("bold"),
      italic: current.isActive("italic"),
      underline: current.isActive("underline"),
      strike: current.isActive("strike"),
      bulletList: current.isActive("bulletList"),
      orderedList: current.isActive("orderedList"),
      blockquote: current.isActive("blockquote"),
      link: current.isActive("link"),
    }),
  });
  const chain = () => editor.chain().focus();
  const buttons = [
    { key: "bold", icon: Bold, active: state.bold, run: () => chain().toggleBold().run() },
    { key: "italic", icon: Italic, active: state.italic, run: () => chain().toggleItalic().run() },
    { key: "underline", icon: Underline, active: state.underline, run: () => chain().toggleUnderline().run() },
    { key: "strike", icon: Strikethrough, active: state.strike, run: () => chain().toggleStrike().run() },
    { key: "bulletList", icon: List, active: state.bulletList, run: () => chain().toggleBulletList().run() },
    { key: "orderedList", icon: ListOrdered, active: state.orderedList, run: () => chain().toggleOrderedList().run() },
    { key: "blockquote", icon: TextQuote, active: state.blockquote, run: () => chain().toggleBlockquote().run() },
    {
      key: "link",
      icon: Link2,
      active: state.link,
      run: () => (state.link ? chain().extendMarkRange("link").unsetLink().run() : setLinking(true)),
    },
  ] as const;
  return (
    <>
      <div
        role="toolbar"
        aria-label={t("toolbar")}
        aria-orientation="horizontal"
        className="flex shrink-0 flex-wrap items-center gap-0.5 border-b px-2 py-1"
        onKeyDown={(event) => {
          // Arrow keys move between the buttons (one tab stop).
          if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
          const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          if (index < 0) return;
          event.preventDefault();
          const step = event.key === "ArrowRight" ? 1 : -1;
          items[(index + step + items.length) % items.length]?.focus();
        }}
      >
        {buttons.map((button, index) => (
          <Button
            key={button.key}
            type="button"
            variant="ghost"
            size="icon"
            className={cn("size-8", button.active && "bg-accent text-accent-foreground")}
            aria-label={button.key === "link" && state.link ? t("unlink") : t(button.key)}
            aria-pressed={button.key === "link" ? undefined : button.active}
            tabIndex={index === 0 ? 0 : -1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={button.run}
          >
            <button.icon className="size-4" aria-hidden="true" />
          </Button>
        ))}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label={t("clear")}
          tabIndex={-1}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => chain().unsetAllMarks().clearNodes().run()}
        >
          <RemoveFormatting className="size-4" aria-hidden="true" />
        </Button>
      </div>
      <LinkDialog
        open={linking}
        onClose={() => {
          setLinking(false);
          editor.commands.focus();
        }}
        onApply={(href, text) => {
          setLinking(false);
          if (editor.state.selection.empty) {
            chain()
              .insertContent({ type: "text", text: text || href.replace(/^mailto:/, ""), marks: [{ type: "link", attrs: { href } }] })
              .run();
          } else {
            chain().extendMarkRange("link").setLink({ href }).run();
          }
        }}
        withText={editor.state.selection.empty}
      />
    </>
  );
}

function LinkDialog({
  open,
  withText,
  onClose,
  onApply,
}: {
  open: boolean;
  withText: boolean;
  onClose: () => void;
  onApply: (href: string, text: string) => void;
}) {
  const t = useTranslations("compose.format");
  const [address, setAddress] = useState("");
  const [text, setText] = useState("");
  const [invalid, setInvalid] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setAddress("");
          setText("");
          setInvalid(false);
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-sm">
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            // The editor may sit in a form of its own, which this isn't.
            event.stopPropagation();
            const href = normalizeLink(address);
            if (!href) {
              setInvalid(true);
              return;
            }
            onApply(href, text.trim());
            setAddress("");
            setText("");
            setInvalid(false);
          }}
        >
          <DialogHeader>
            <DialogTitle>{t("linkTitle")}</DialogTitle>
            <DialogDescription>{t("linkDescription")}</DialogDescription>
          </DialogHeader>
          {withText && (
            <Input
              value={text}
              onChange={(event) => setText(event.target.value)}
              aria-label={t("linkText")}
              placeholder={t("linkText")}
              maxLength={500}
            />
          )}
          <Input
            autoFocus
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setInvalid(false);
            }}
            aria-label={t("linkAddress")}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? "link-invalid" : undefined}
            placeholder={t("linkPlaceholder")}
            maxLength={2000}
          />
          {invalid && (
            <p id="link-invalid" className="text-sm text-destructive">
              {t("linkInvalid")}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={!address.trim()}>
              {t("linkApply")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
