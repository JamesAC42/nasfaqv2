import { AdminAltWatch } from "@/app/components/admin/admin-alt-watch";
import { requireFeature } from "@/app/lib/features-server";

export async function generateMetadata() {
  await requireFeature("alt-watch");
  return { title: "Alt watch" };
}

export default async function Page() {
  await requireFeature("alt-watch");
  return <AdminAltWatch />;
}
