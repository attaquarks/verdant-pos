import { supabaseSafeFetch } from "@/lib/supabase/transport";
import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { getServerSupabaseConfig } from "@/lib/supabase/server-config";
import { authCookiesSecure } from "@/lib/auth-cookie-options";

export async function proxy(request: NextRequest) {
  // Public email shells never read/refresh an unrelated application identity.
  if (
    ["/auth/callback", "/reset-password", "/auth/email-code"].includes(request.nextUrl.pathname)
  ) {
    const response = NextResponse.next({ request });
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Referrer-Policy", "no-referrer");
    return response;
  }
  const config = getServerSupabaseConfig();
  if (!config) return NextResponse.next({ request });
  let response = NextResponse.next({ request });
  const supabase = createServerClient(config.url, config.key, {
    global: { fetch: supabaseSafeFetch(config.url) },
    cookieOptions: { secure: authCookiesSecure(process.env.APP_URL || request.nextUrl.origin) },
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(values) {
        values.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        values.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
      },
    },
  });
  // Refresh via a server-verified user; never authorize with getSession() alone.
  await supabase.auth.getUser();
  // Authenticated content must never enter a shared cache.
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|icon.svg|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
