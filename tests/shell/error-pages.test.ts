import { createElement, type ComponentProps, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import messages from "@/messages/en.json";
import ErrorPage from "@/app/error";
import GlobalError from "@/app/global-error";

/** The markup with React's escaping undone, to compare with the catalogue. */
function render(element: Parameters<typeof renderToStaticMarkup>[0]) {
  return renderToStaticMarkup(element).replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

/** The page inside the app's message provider, as the root layout gives it. */
function withMessages(page: ReactElement) {
  const props = { locale: "en", messages, timeZone: "UTC" } as ComponentProps<typeof NextIntlClientProvider>;
  return createElement(NextIntlClientProvider, props, page);
}

const failure = Object.assign(new Error("private detail from the server"), { digest: "4011950137" });

describe("the error pages", () => {
  it("say something went wrong, give the reference and offer to try again, never the error itself", () => {
    const html = render(
      withMessages(createElement(ErrorPage, { error: failure, reset: () => undefined })),
    );
    expect(html).toContain(messages.errors.title);
    expect(html).toContain(messages.errors.body);
    expect(html).toContain(messages.errors.reference.replace("{digest}", "4011950137"));
    expect(html).toContain(messages.errors.retry);
    expect(html).not.toContain("private detail");
  });

  it("leaves the reference out when there is none", () => {
    const html = render(
      withMessages(createElement(ErrorPage, { error: new Error("x"), reset: () => undefined })),
    );
    expect(html).not.toContain(messages.errors.reference.split("{digest}")[0]);
  });

  it("renders the whole page without the message provider when the root layout failed", () => {
    const html = render(createElement(GlobalError, { error: failure, reset: () => undefined }));
    expect(html).toMatch(/^<html lang="en">/);
    expect(html).toContain(messages.errors.title);
    expect(html).toContain(messages.errors.body);
    expect(html).toContain(messages.errors.reference.replace("{digest}", "4011950137"));
    expect(html).toContain(messages.errors.retry);
    expect(html).not.toContain("private detail");
    expect(html).not.toMatch(/[{}]/);
  });
});
