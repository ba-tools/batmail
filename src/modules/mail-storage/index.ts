// The mail-storage module's public surface: other modules import only from here.
export { TRASH_RETENTION_DAYS, isTrashRetentionDays, type TrashRetentionDays } from "./domain/trash-retention";
export {
  getTrashRetention,
  purgeExpiredTrash,
  scheduleTrashRetentionPurge,
  setTrashRetention,
  TrashRetentionError,
  type TrashRetention,
} from "./infrastructure/trash-retention";
