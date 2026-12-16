import { createCn } from "cn/config";

/**
 * Class names, merged the Tailwind way, aware of the design system's own
 * type sizes and shadows (so `text-body text-muted-foreground` keeps both).
 */
export const cn = createCn({
  extend: {
    classGroups: {
      "font-size": [{ text: ["overline", "ui", "body", "tab", "title", "display"] }],
      shadow: [{ shadow: ["raised", "overlay", "floating"] }],
    },
  },
});
