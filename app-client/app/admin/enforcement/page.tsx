import { AdminEnforcement } from "@/app/components/admin/admin-enforcement";
import { requireFeature } from "@/app/lib/features-server";

export async function generateMetadata() {
  await requireFeature("alt-watch");
  return { title: "Enforcement" };
}

export default async function Page() {
  await requireFeature("alt-watch");
  return <AdminEnforcement />;
}
