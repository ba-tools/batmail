import sanitizeHtml from "sanitize-html";

const BLOCKED_CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src data: cid:; style-src 'unsafe-inline'; font-src 'none'; form-action 'none'; base-uri 'none'";
const REMOTE_CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src data: cid: https: http:; style-src 'unsafe-inline'; font-src 'none'; form-action 'none'; base-uri 'none'";

export function sanitizeEmailHtml(
  value: string,
  options: { allowRemoteContent?: boolean } = {},
): string {
  const allowRemoteContent = options.allowRemoteContent === true;
  const body = sanitizeHtml(value, {
    allowedTags: [
      "a",
      "abbr",
      "article",
      "b",
      "blockquote",
      "br",
      "code",
      "div",
      "em",
      "footer",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "header",
      "hr",
      "i",
      "img",
      "li",
      "main",
      "ol",
      "p",
      "pre",
      "section",
      "small",
      "span",
      "strong",
      "table",
      "tbody",
      "td",
      "th",
      "thead",
      "tr",
      "u",
      "ul",
    ],
    allowedAttributes: {
      a: ["href", "title", "target", "rel"],
      img: ["src", "alt", "title", "width", "height"],
      "*": ["style"],
    },
    allowedSchemes: [
      "mailto",
      "cid",
      "data",
      "http",
      "https",
    ],
    allowedSchemesByTag: {
      a: ["mailto", "http", "https"],
      img: [
        "cid",
        "data",
        ...(allowRemoteContent ? ["http", "https"] : []),
      ],
    },
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attributes) => ({
        tagName,
        attribs: {
          ...attributes,
          target: "_blank",
          rel: "noopener noreferrer nofollow",
        },
      }),
    },
    disallowedTagsMode: "discard",
    enforceHtmlBoundary: true,
  });
  const contentSecurityPolicy = allowRemoteContent
    ? REMOTE_CONTENT_SECURITY_POLICY
    : BLOCKED_CONTENT_SECURITY_POLICY;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}"><meta name="referrer" content="no-referrer"></head><body>${body}</body></html>`;
}
