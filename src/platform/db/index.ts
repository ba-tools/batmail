// Database helpers anyone may use. The Prisma client itself is imported from
// "@/platform/db/prisma", and only in infrastructure/ code.
export { checkDatabase, disconnectDatabase, isUniqueViolation } from "./health";
