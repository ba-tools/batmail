import { redirect } from "next/navigation";

// Addresses are managed under /admin.
export default function AccountsPage() {
  redirect("/admin/addresses");
}
