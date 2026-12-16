// The privacy module's public surface: other modules import only from here.
export { getPrivacySettings, updatePrivacySettings } from "./infrastructure/privacy-settings";
export {
  DEFAULT_PRIVACY_SETTINGS,
  REMOTE_CONTENT_DEFAULTS,
  type PrivacySettings,
  type RemoteContentDefault,
} from "./domain/privacy-settings";
