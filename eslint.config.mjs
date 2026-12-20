import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    // Words people read come from the message catalogue (src/messages), so
    // every one can be translated. Punctuation and symbols may stay inline.
    files: ["src/app/**/*.tsx", "src/components/**/*.tsx"],
    ignores: ["src/components/ui/**"],
    rules: {
      "react/jsx-no-literals": [
        "error",
        {
          noStrings: false,
          ignoreProps: true,
          allowedStrings: ["·", "—", "–", "…", "/", "|", "(", ")", ":", ",", ".", "@", "+", "×", "•", "*", "→", "←", "?", "--", "&nbsp;"],
        },
      ],
    },
  },
  {
    rules: {
      // Every service takes the request context first, used or not.
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^(ctx|_)", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
    },
  },
  globalIgnores([
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "src/generated/**",
    "coverage/**",
    "demo/.next/**",
    "demo/out/**",
  ]),
]);

export default eslintConfig;
