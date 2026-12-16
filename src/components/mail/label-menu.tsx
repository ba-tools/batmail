"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Plus, Tag } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

const LABEL_PATTERN = /^[^<>{}\u0000-\u001f]+$/;
export const LABEL_MAX_LENGTH = 32;

/**
 * Adds or removes labels on the chosen messages. `applied` lists the labels
 * every chosen message already has.
 */
export function LabelMenu({
  labels,
  applied,
  disabled,
  onChange,
}: {
  labels: string[];
  applied: Set<string>;
  disabled?: boolean;
  onChange: (label: string, add: boolean) => void;
}) {
  const t = useTranslations("mail.labels");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const trimmed = name.trim();
  const valid =
    trimmed.length > 0 &&
    trimmed.length <= LABEL_MAX_LENGTH &&
    LABEL_PATTERN.test(trimmed);

  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                disabled={disabled}
                aria-label={t("open")}
              >
                <Tag />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("open")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="start" className="w-56">
          <DropdownMenuLabel>{t("title")}</DropdownMenuLabel>
          {labels.map((label) => (
            <DropdownMenuCheckboxItem
              key={label}
              checked={applied.has(label)}
              onCheckedChange={(checked) => onChange(label, checked === true)}
            >
              {label}
            </DropdownMenuCheckboxItem>
          ))}
          {labels.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => setCreating(true)}>
            <Plus />
            {t("new")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={creating}
        onOpenChange={(open) => {
          setCreating(open);
          if (!open) setName("");
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!valid) return;
              onChange(trimmed, true);
              setCreating(false);
              setName("");
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("newTitle")}</DialogTitle>
              <DialogDescription>{t("newDescription")}</DialogDescription>
            </DialogHeader>
            <Input
              autoFocus
              value={name}
              maxLength={LABEL_MAX_LENGTH}
              onChange={(event) => setName(event.target.value)}
              aria-label={t("name")}
              placeholder={t("namePlaceholder")}
            />
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreating(false)}
              >
                {t("cancel")}
              </Button>
              <Button type="submit" disabled={!valid}>
                {t("apply")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
