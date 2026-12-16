import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { IntlMessageFormat } from "intl-messageformat";
import { describe, expect, it } from "vitest";
import messages from "@/messages/en.json";
import { sourceFiles } from "../support/ui-sources";

// Every user-facing component and page.
const CATALOGUE_SCANNED = [
  ...sourceFiles("src/components"),
  ...sourceFiles("src/app").filter((path) => !path.includes("/api/")),
];

const TEXT_ATTRIBUTES = new Set([
  "aria-label",
  "aria-description",
  "aria-placeholder",
  "aria-roledescription",
  "aria-valuetext",
  "placeholder",
  "title",
  "alt",
  "label",
  "description",
  "confirmLabel",
]);
const hasWords = (value: string) => /\p{L}{2,}/u.test(value);

/** User-facing text written straight into a component instead of the catalogue. */
function hardCodedText(path: string): string[] {
  const source = ts.createSourceFile(
    path,
    readFileSync(resolve(process.cwd(), path), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: string[] = [];
  const where = (node: ts.Node) =>
    `${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node) && hasWords(node.text)) {
      found.push(`${where(node)} text "${node.text.trim()}"`);
    }
    if (
      ts.isJsxAttribute(node) &&
      TEXT_ATTRIBUTES.has(node.name.getText(source)) &&
      node.initializer
    ) {
      const value = ts.isStringLiteral(node.initializer)
        ? node.initializer.text
        : ts.isJsxExpression(node.initializer) &&
            node.initializer.expression &&
            ts.isStringLiteralLike(node.initializer.expression)
          ? node.initializer.expression.text
          : null;
      if (value && hasWords(value)) {
        found.push(`${where(node)} ${node.name.getText(source)}="${value}"`);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText(source);
      const first = node.arguments[0];
      if (
        /^toast(\.\w+)?$/.test(callee) &&
        first &&
        ts.isStringLiteralLike(first) &&
        hasWords(first.text)
      ) {
        found.push(`${where(node)} ${callee}("${first.text}")`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function leafMessages(value: unknown, prefix = ""): Array<[string, string]> {
  if (typeof value === "string") return [[prefix, value]];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    leafMessages(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe("UI text comes from the message catalogue", () => {
  it("has no hard-coded text in the rebuilt screens", () => {
    expect(CATALOGUE_SCANNED.flatMap(hardCodedText)).toEqual([]);
  });

  it("catches hard-coded text when it appears", () => {
    // The scanner itself is checked against a known-bad snippet.
    const probe = resolve(process.cwd(), "tests/catalogue/fixtures/hard-coded.tsx");
    expect(hardCodedText("tests/catalogue/fixtures/hard-coded.tsx")).toHaveLength(3);
    expect(probe).toBeTruthy();
  });

  it("parses every catalogue message as ICU", () => {
    for (const [key, message] of leafMessages(messages)) {
      expect(() => new IntlMessageFormat(message, "en"), key).not.toThrow();
    }
  });
});

describe("layouts are right-to-left safe", () => {
  // Physical left/right utilities flip wrongly in RTL; logical ones (ms, me,
  // ps, pe, start, end, text-start, border-s) don't.
  const PHYSICAL =
    /(?<![\w-])-?(?:ml|mr|pl|pr|left|right|border-l|border-r|rounded-l|rounded-r|rounded-[tb][lr]|scroll-m[lr]|scroll-p[lr])-[\w[\]().%/-]+|(?<![\w-])(?:text-left|text-right|float-left|float-right)(?![\w-])/g;

  it("spots physical classes when they appear", () => {
    const probe = 'className="ml-2 ps-2 text-left start-0 right-3"';
    expect(probe.match(PHYSICAL)).toEqual(["ml-2", "text-left", "right-3"]);
  });

  it("uses logical spacing and alignment in the app's own components", () => {
    const offenders = [
      ...sourceFiles("src/components").filter((path) => !path.startsWith("src/components/ui/")),
      ...sourceFiles("src/app").filter((path) => !path.includes("/api/")),
    ].flatMap((path) => {
      const text = readFileSync(resolve(process.cwd(), path), "utf8");
      const classStrings = text.match(/className=(?:"[^"]*"|\{[^}]*\})|cn\([^)]*\)/g) ?? [];
      return classStrings.flatMap((value) =>
        [...value.matchAll(PHYSICAL)].map((match) => `${path}: ${match[0]}`),
      );
    });
    expect(offenders).toEqual([]);
  });
});
