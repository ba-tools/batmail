"use client";

import { AlertTriangle, RotateCcw } from "lucide-react";
import messages from "@/messages/en.json";

// The root layout (and its message provider) failed, so this page reads the
// catalogue directly.
const t = messages.errors;

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          fontFamily:
            "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
          background: "#f6f6f3",
          color: "#1b1b1f",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            minHeight: "100vh",
            padding: "2rem",
          }}
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: "1.5rem",
              maxWidth: "28rem",
              textAlign: "center",
            }}
          >
            <div
              style={{
                width: "4rem",
                height: "4rem",
                borderRadius: "1.5rem",
                background: "rgba(176, 41, 35, 0.1)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <AlertTriangle
                style={{ width: "2rem", height: "2rem", color: "#b02923" }}
              />
            </div>
            <div>
              <h1
                style={{
                  fontSize: "1.5rem",
                  fontWeight: 700,
                  margin: 0,
                }}
              >
                {t.title}
              </h1>
              <p
                style={{
                  marginTop: "0.5rem",
                  fontSize: "0.875rem",
                  color: "#5f5f66",
                }}
              >
                {t.body}
              </p>
              {error.digest && (
                <p
                  style={{
                    marginTop: "0.25rem",
                    fontSize: "0.75rem",
                    color: "#5f5f66",
                    fontFamily: "monospace",
                  }}
                >
                  {t.reference.replace("{digest}", error.digest)}
                </p>
              )}
            </div>
            <button
              onClick={reset}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "0.5rem",
                padding: "0.625rem 1.25rem",
                borderRadius: "999px",
                background: "#26262b",
                color: "#ffffff",
                fontSize: "0.875rem",
                fontWeight: 600,
                border: "none",
                cursor: "pointer",
              }}
            >
              <RotateCcw
                style={{ width: "1rem", height: "1rem" }}
              />
              {t.retry}
            </button>
          </div>
        </div>
      </body>
    </html>
  );
}
