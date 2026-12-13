// GET /auth/logout — clear the session cookie.
import { cookieHeader } from "../_shared.js";

export async function onRequestGet() {
  return new Response(null, {
    status: 302,
    headers: {
      Location: "/",
      "Set-Cookie": cookieHeader("hw_session", "", 0),
      "Cache-Control": "no-store",
    },
  });
}
