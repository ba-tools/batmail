// The activity module's public surface: other modules import only from here.
export { listActivity, type ActivityEntry } from "./infrastructure/activity-log";
export {
  ACTIVITY_ACTORS,
  ACTIVITY_CATEGORIES,
  activityMessageKey,
  categoryOf,
  type ActivityActorFilter,
  type ActivityCategory,
} from "./domain/activity-catalog";
