import { describe, expect, it } from "vitest";
import messages from "@/messages/en.json";
import { CLOUD_URL } from "@/components/cloud/cloud-link";
import { SETTINGS_SECTIONS, settingsSections } from "@/components/settings/settings-registry";
import { SIDEBAR_ENTRIES, sidebarEntries } from "@/components/shell/sidebar-registry";

function message(key: string): unknown {
  return key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], messages);
}

describe("the sidebar registry", () => {
  it("lists the admin area as before, then the Cloud entries", () => {
    expect(sidebarEntries("admin").map((entry) => entry.id)).toEqual([
      "addresses",
      "domains",
      "routing",
      "deliverability",
      "providers",
      "activity",
      "settings",
      "people",
      "workspaces",
    ]);
    expect(sidebarEntries("admin").filter((entry) => entry.href).map((entry) => entry.href)).toEqual([
      "/admin/addresses",
      "/admin/domains",
      "/admin/routing",
      "/admin/deliverability",
      "/admin/providers",
      "/admin/activity",
      "/admin/settings",
    ]);
  });

  it("marks People and Workspaces as Cloud features that open a dialog, not a page", () => {
    for (const id of ["people", "workspaces"]) {
      const entry = SIDEBAR_ENTRIES.find((each) => each.id === id)!;
      expect(entry.badge).toBe("cloud");
      expect(entry.href).toBeUndefined();
      expect(entry.component).toBeTypeOf("function");
    }
  });

  it("keeps Finish setup at the top of both areas", () => {
    expect(sidebarEntries("setup").map((entry) => entry.id)).toEqual(["finish-setup"]);
  });

  it("sorts each area by order, whatever order the entries are written in", () => {
    const [first, second] = SIDEBAR_ENTRIES.filter((entry) => entry.area === "admin");
    expect(sidebarEntries("admin", [second, first]).map((entry) => entry.id)).toEqual([first.id, second.id]);
  });

  it("has unique ids, a label in the catalogue and a link or a component for every entry", () => {
    expect(new Set(SIDEBAR_ENTRIES.map((entry) => entry.id)).size).toBe(SIDEBAR_ENTRIES.length);
    for (const entry of SIDEBAR_ENTRIES) {
      expect(typeof message(entry.labelKey), entry.labelKey).toBe("string");
      expect(Boolean(entry.href) !== Boolean(entry.component), entry.id).toBe(true);
    }
  });
});

describe("the settings registry", () => {
  it("lists the sections in order, Cloud last", () => {
    expect(settingsSections().map((section) => section.id)).toEqual([
      "sessions",
      "appearance",
      "privacy",
      "trash-retention",
      "devices",
      "backups",
      "webhook-address",
      "updates",
      "guided-setup",
      "people-and-workspaces",
    ]);
    expect(SETTINGS_SECTIONS.find((section) => section.id === "people-and-workspaces")?.badge).toBe("cloud");
    expect(SETTINGS_SECTIONS.filter((section) => section.badge).map((section) => section.id)).toEqual([
      "people-and-workspaces",
    ]);
  });

  it("has unique ids (anchors), a label in the catalogue and a component for every section", () => {
    expect(new Set(SETTINGS_SECTIONS.map((section) => section.id)).size).toBe(SETTINGS_SECTIONS.length);
    for (const section of SETTINGS_SECTIONS) {
      expect(section.id).toMatch(/^[a-z][a-z-]*$/);
      expect(typeof message(section.labelKey), section.labelKey).toBe("string");
      expect(section.component).toBeTypeOf("function");
    }
  });

  it("sorts by order, whatever order the entries are written in", () => {
    const reversed = [...SETTINGS_SECTIONS].reverse();
    expect(settingsSections(reversed).map((section) => section.id)).toEqual(
      settingsSections().map((section) => section.id),
    );
  });
});

describe("Move to Cloud", () => {
  it("names both paid plans, and links nowhere until the Cloud site is set", () => {
    expect(message("cloud.plans.keys.title")).toBe("Cloud with your keys");
    expect(message("cloud.plans.managed.title")).toBe("Managed cloud");
    expect(String(message("cloud.plans.keys.body"))).toMatch(/platform fee/);
    expect(String(message("cloud.plans.managed.body"))).toMatch(/Provider costs are included/);
    expect(CLOUD_URL).toBe("");
  });
});
