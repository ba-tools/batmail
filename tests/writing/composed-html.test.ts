import { describe, expect, it } from "vitest";
import {
  composedHtmlToText,
  isBlankHtml,
  sanitizeComposedHtml,
  textToComposedHtml,
  withSignature,
} from "@/modules/mail-content/domain/composed-html";
import { sentBody } from "@/modules/drafts/infrastructure/draft-service";
import { SignatureTooLongError, storedSignature } from "@/modules/addresses/infrastructure/managed-addresses";
import { splitRecipients, suggestionValue } from "@/components/compose/recipient-field";
import { normalizeLink } from "@/components/compose/rich-text-editor";

describe("composed mail keeps only the editor's formatting", () => {
  it("drops scripts, handlers, styles, images, headings and unsafe links", () => {
    const html = sanitizeComposedHtml(
      '<p style="color:red" class="x" onclick="steal()">Hi <strong>Anna</strong> <script>alert(1)</script>' +
        '<img src="https://track.example/pixel.gif"><a href="javascript:alert(1)">click</a> ' +
        '<a href="data:text/html,x">data</a> <a href="//evil.example">relative</a></p>' +
        '<h1>Big</h1><iframe src="https://x"></iframe><form><input></form><table><tr><td>cell</td></tr></table>',
    );
    expect(html).not.toMatch(/script|onclick|style=|class=|<img|<h1|iframe|<form|<input|<table|javascript:|data:|evil/);
    expect(html).toContain("<strong>Anna</strong>");
    // Text of a dropped link stays as words.
    expect(html).toContain("<span>click</span>");
    expect(html).toContain("Big");
    expect(html).toContain("cell");
  });

  it("keeps lists, quotes, code and web or mail links, opening outside without a referrer", () => {
    const html = sanitizeComposedHtml(
      '<ul><li>one</li></ul><ol><li>two</li></ol><blockquote><p>said</p></blockquote><p><code>x()</code> ' +
        '<em>a</em> <u>b</u> <s>c</s> <a href="https://bat.example/doc" rel="opener" target="_self">doc</a> ' +
        '<a href="mailto:anna@x.example">mail</a></p>',
    );
    expect(html).toBe(
      '<ul><li>one</li></ul><ol><li>two</li></ol><blockquote><p>said</p></blockquote><p><code>x()</code> ' +
        '<em>a</em> <u>b</u> <s>c</s> <a href="https://bat.example/doc" target="_blank" rel="noopener noreferrer">doc</a> ' +
        '<a href="mailto:anna@x.example" target="_blank" rel="noopener noreferrer">mail</a></p>',
    );
  });

  it("writes the plain-text alternative the way a careful mail client does", () => {
    const text = composedHtmlToText(
      '<p>Hi <strong>Anna</strong>,</p><p>See <a href="https://bat.example/doc">the doc</a> and https://bat.example.</p>' +
        "<ul><li>one</li><li>two</li></ul><ol><li>first</li></ol><blockquote><p>you wrote</p></blockquote><p>Bye</p>",
    );
    expect(text).toBe(
      "Hi Anna,\nSee the doc <https://bat.example/doc> and https://bat.example.\n * one\n * two\n\n 1. first\n\n> you wrote\n\nBye",
    );
  });

  it("still writes the plain text, with its words and paragraphs, when the HTML is nested too deep to walk", () => {
    for (const [open, close] of [["<div>", "</div>"], ["<blockquote>", "</blockquote>"], ["<b>", "</b>"]]) {
      const deep = `<p>Top</p>${open.repeat(20_000)}<p>Deep &amp; down</p>${close.repeat(20_000)}<p>End</p>`;
      expect(composedHtmlToText(sanitizeComposedHtml(deep)).split(/\n+/)).toEqual(["Top", "Deep & down", "End"]);
    }
  });

  it("knows an empty body", () => {
    expect(isBlankHtml("")).toBe(true);
    expect(isBlankHtml("<p></p>")).toBe(true);
    expect(isBlankHtml("<p><br></p><p>&nbsp;</p>")).toBe(true);
    expect(isBlankHtml("<p>x</p>")).toBe(false);
  });

  it("turns typed plain text into paragraphs, escaped", () => {
    expect(textToComposedHtml('a <b> & "c"\nline\n\nnext')).toBe(
      "<p>a &lt;b&gt; &amp; &quot;c&quot;<br>line</p><p>next</p>",
    );
    expect(textToComposedHtml("")).toBe("");
  });
});

describe("signatures", () => {
  it("go under a '-- ' line in both forms, and only when there is one", () => {
    const body = { html: "<p>Hello</p>", text: "Hello" };
    expect(withSignature(body, "<p>Ada<br>Bat Labs</p>")).toEqual({
      html: '<p>Hello</p><div class="batmail-signature">-- <br><p>Ada<br />Bat Labs</p></div>',
      text: "Hello\n\n-- \nAda\nBat Labs",
    });
    expect(withSignature(body, null)).toBe(body);
    expect(withSignature(body, "<p></p>")).toBe(body);
    // A stored signature is sanitized again on the way out.
    expect(withSignature(body, '<p onclick="x()">Me<script>1</script></p>').html).not.toMatch(/onclick|script/);
  });

  it("are added to an HTML draft and to a plain-text one", () => {
    expect(sentBody({ htmlBody: "<p>Hi</p>", textBody: "Hi" }, "<p>Me</p>")).toEqual({
      htmlBody: '<p>Hi</p><div class="batmail-signature">-- <br><p>Me</p></div>',
      textBody: "Hi\n\n-- \nMe",
    });
    expect(sentBody({ htmlBody: null, textBody: "Plain" }, "<p>Me</p>")).toEqual({
      htmlBody: null,
      textBody: "Plain\n\n-- \nMe",
    });
    expect(sentBody({ htmlBody: null, textBody: null }, null)).toEqual({ htmlBody: null, textBody: null });
  });

  it("are stored sanitized, bounded and removable", () => {
    expect(storedSignature('<p style="x">Me <img src="https://x/y.png"></p>')).toBe("<p>Me </p>");
    expect(storedSignature("<p></p>")).toBeNull();
    expect(storedSignature(null)).toBeNull();
    expect(() => storedSignature(`<p>${"a".repeat(20_001)}</p>`)).toThrow(SignatureTooLongError);
  });
});

describe("recipients", () => {
  it("splits typed and pasted text, keeping names with their address", () => {
    expect(splitRecipients("anna@x.example, bob@y.example;carol@z.example\ndave@w.example")).toEqual([
      "anna@x.example",
      "bob@y.example",
      "carol@z.example",
      "dave@w.example",
    ]);
    expect(splitRecipients("anna@x.example bob@y.example")).toEqual(["anna@x.example", "bob@y.example"]);
    expect(splitRecipients('Anna Lindqvist <anna@x.example>, "Bob, Jr" <bob@y.example>')).toEqual([
      "Anna Lindqvist <anna@x.example>",
      '"Bob, Jr" <bob@y.example>',
    ]);
    expect(splitRecipients("Anna Lindqvist anna@x.example")).toEqual(['"Anna Lindqvist" <anna@x.example>']);
    expect(splitRecipients("not an address")).toEqual(["not an address"]);
  });

  it("writes a chosen suggestion with the person's name, made safe", () => {
    expect(suggestionValue({ address: "anna@x.example", name: "Anna Lindqvist" })).toBe('"Anna Lindqvist" <anna@x.example>');
    expect(suggestionValue({ address: "anna@x.example", name: 'A "<b>" \\' })).toBe('"A b" <anna@x.example>');
    expect(suggestionValue({ address: "anna@x.example", name: null })).toBe("anna@x.example");
  });
});

describe("links in the editor", () => {
  it("accepts web and mail addresses, assuming https", () => {
    expect(normalizeLink("bat.example/doc")).toBe("https://bat.example/doc");
    expect(normalizeLink("http://bat.example")).toBe("http://bat.example/");
    expect(normalizeLink("anna@x.example")).toBe("mailto:anna@x.example");
    expect(normalizeLink("mailto:anna@x.example")).toBe("mailto:anna@x.example");
    expect(normalizeLink("javascript:alert(1)")).toBeNull();
    expect(normalizeLink("data:text/html,x")).toBeNull();
    expect(normalizeLink("  ")).toBeNull();
  });
});
