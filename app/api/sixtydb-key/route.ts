import { NextResponse } from "next/server";

/**
 * Returns the 60db API key for the browser to open WS connections.
 *
 * Security note: 60db doesn't (yet) expose a short-lived token-mint
 * endpoint like Deepgram does (deepgram.auth.grantToken()). For now the
 * route ships the long-lived SIXTYDB_API_KEY directly — DO NOT expose
 * the deployed URL to untrusted users without adding auth gating or a
 * server-side WebSocket proxy first.
 *
 * When 60db ships a /token surface, swap the body below to a fetch()
 * against it — the route signature stays identical.
 */
export async function POST() {
  const key = process.env.SIXTYDB_API_KEY;
  if (!key) {
    return NextResponse.json(
      { error: "SIXTYDB_API_KEY is not set on the server." },
      { status: 500 },
    );
  }
  return NextResponse.json({ api_key: key });
}
