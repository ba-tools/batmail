// The search module's public surface: other modules import only from here.
export { likeContains, parseSearchQuery, startOfDayIn } from "./domain/search-query";
export type { ParsedSearch, SearchFolder } from "./domain/search-query";
