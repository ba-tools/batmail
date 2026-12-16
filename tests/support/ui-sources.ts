import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/** The directories that hold the mailbox UI. */
export const MAILBOX_UI_DIRECTORIES = [
  "src/components/mail",
  "src/components/shell",
  "src/components/compose",
  "src/components/admin",
  "src/app/(app)",
];

export function sourceFiles(directory: string): string[] {
  const root = resolve(process.cwd(), directory);
  const files: string[] = [];
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    if (statSync(path).isDirectory()) files.push(...sourceFiles(join(directory, entry)));
    else if (/\.(ts|tsx)$/.test(entry)) files.push(join(directory, entry));
  }
  return files;
}

/** Every mailbox UI source file, as [path, contents]. */
export function mailboxUiSources(): Array<[string, string]> {
  return MAILBOX_UI_DIRECTORIES.flatMap(sourceFiles).map((path) => [
    path,
    readFileSync(resolve(process.cwd(), path), "utf8"),
  ]);
}
