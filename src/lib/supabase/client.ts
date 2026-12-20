import type { SupabaseClient } from "@supabase/supabase-js";
import { CloudflareTetherClient, readCloudflareApiUrl } from "@/lib/cloudflare/client";

let browserClient: SupabaseClient | null | undefined;

export function getSupabaseBrowserClient(): SupabaseClient | null {
  if (typeof window === "undefined") {
    return null;
  }

  if (browserClient !== undefined) {
    return browserClient;
  }

  const apiUrl = readCloudflareApiUrl();
  browserClient = apiUrl
    ? (new CloudflareTetherClient(apiUrl) as unknown as SupabaseClient)
    : null;

  return browserClient;
}
