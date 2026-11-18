import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

/**
 * Streams a shipping label PDF from the private shipping_labels bucket.
 * The ticket_labels row is read as the signed-in person, so row-level
 * security decides who may see it; only then is the file fetched with the
 * service role. Anything refused or missing is a 404.
 */
export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id") ?? "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return new NextResponse(null, { status: 400 });
  const supabase = await createClient();
  const { data: row } = await supabase.from("ticket_labels").select("id, pdf_path, tracking").eq("id", id).maybeSingle();
  if (!row?.pdf_path) return new NextResponse(null, { status: 404 });
  const { data, error } = await createAdminClient().storage.from("shipping_labels").download(row.pdf_path);
  if (error || !data) return new NextResponse(null, { status: 404 });
  const name = `label-${(row.tracking ?? row.id).replace(/[^A-Za-z0-9]/g, "")}.pdf`;
  return new NextResponse(data, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="${name}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
