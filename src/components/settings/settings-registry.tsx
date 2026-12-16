"use client";

import type { ComponentType, ReactNode } from "react";
import { ArchiveRestore, Bell, CloudDownload, Compass, KeyRound, Palette, Shield, Trash2, Users, Webhook, type LucideIcon } from "lucide-react";
import type { MessageKey } from "@/components/registry/message-key";
import { DevicesSection } from "@/components/admin/devices-section";
import { CloudSettingsSection } from "@/components/cloud/cloud-settings-section";
import { GuidedSetupSection } from "@/components/onboarding/guided-setup-section";
import { AppearanceSection } from "@/components/settings/appearance";
import { PrivacySection } from "@/components/settings/privacy";
import { BackupsSection } from "@/components/settings/backups-section";
import { SessionsSection } from "@/components/settings/sessions";
import { TrashRetentionSection } from "@/components/settings/trash-retention";
import { UpdatesSection } from "@/components/settings/updates-section";
import { WebhookAddressSection } from "@/components/settings/webhook-address";

/** What the settings page hands each section. */
export type SettingsSectionProps = {
  /** Drawn beside the section's heading, from the entry's `badge`. */
  badge?: ReactNode;
};

export type SettingsSectionEntry = {
  /** Also the section's anchor: /admin/settings#<id>. */
  id: string;
  labelKey: MessageKey;
  icon: LucideIcon;
  /** Lower comes first. */
  order: number;
  component: ComponentType<SettingsSectionProps>;
  /** A feature of Batmail Cloud, marked as such. */
  badge?: "cloud";
};

/**
 * Every section of Settings. To add one, write it as its own component (it
 * draws its own SettingsSection frame) and add one entry here.
 */
export const SETTINGS_SECTIONS: readonly SettingsSectionEntry[] = [
  { id: "sessions", labelKey: "admin.settings.sessions.title", icon: KeyRound, order: 10, component: SessionsSection },
  { id: "appearance", labelKey: "admin.settings.appearance.title", icon: Palette, order: 20, component: AppearanceSection },
  { id: "privacy", labelKey: "admin.settings.privacy.title", icon: Shield, order: 30, component: PrivacySection },
  { id: "trash-retention", labelKey: "admin.settings.trash.title", icon: Trash2, order: 35, component: TrashRetentionSection },
  { id: "devices", labelKey: "admin.settings.devices.title", icon: Bell, order: 40, component: DevicesSection },
  { id: "backups", labelKey: "operations.backups.title", icon: ArchiveRestore, order: 42, component: BackupsSection },
  { id: "webhook-address", labelKey: "admin.domains.webhookAddress.title", icon: Webhook, order: 45, component: WebhookAddressSection },
  { id: "updates", labelKey: "operations.updates.title", icon: CloudDownload, order: 48, component: UpdatesSection },
  { id: "guided-setup", labelKey: "onboarding.settings.title", icon: Compass, order: 50, component: GuidedSetupSection },
  { id: "people-and-workspaces", labelKey: "cloud.settings.title", icon: Users, order: 90, component: CloudSettingsSection, badge: "cloud" },
];

/** The sections in order. */
export function settingsSections(entries: readonly SettingsSectionEntry[] = SETTINGS_SECTIONS) {
  return [...entries].sort((a, b) => a.order - b.order);
}
