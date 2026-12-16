// web-push is CommonJS: its default import isn't the same in Node ESM, tsx and
// Vitest. This picks whichever form the loader gives.
import * as webPushModule from "web-push";

type WebPush = typeof import("web-push");

const loaded = webPushModule as WebPush & { default?: WebPush };
export const webpush: WebPush = loaded.default ?? loaded;
