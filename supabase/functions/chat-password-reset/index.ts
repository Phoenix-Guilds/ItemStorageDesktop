import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const codeAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function constantTimeEqual(left: string, right: string) {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  let difference = leftBytes.length ^ rightBytes.length;
  const length = Math.max(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function createCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (byte) => codeAlphabet[byte % codeAlphabet.length]).join("");
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse(405, { error: "Method not allowed" });

  const adminSecret = Deno.env.get("CHAT_RESET_ADMIN_SECRET") ?? "";
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) return jsonResponse(500, { error: "Service unavailable" });

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "Invalid request" });
  }

  const username = typeof body.username === "string" ? body.username.trim() : "";
  if (!username || username.length > 40) return jsonResponse(400, { error: "Invalid request" });
  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  if (body.action === "issue") {
    const suppliedSecret = typeof body.adminSecret === "string" ? body.adminSecret : "";
    if (adminSecret.length < 32 || !constantTimeEqual(suppliedSecret, adminSecret)) {
      return jsonResponse(403, { error: "Not authorized" });
    }

    const code = createCode();
    const { data, error } = await supabase.rpc("issue_chat_password_reset", {
      p_username: username,
      p_code_hash: await sha256(code),
    });
    if (error) return jsonResponse(500, { error: "Could not issue code" });
    if (!data) return jsonResponse(404, { error: "Account unavailable" });
    return jsonResponse(200, { code });
  }

  if (body.action === "consume") {
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const newPassword = typeof body.newPassword === "string" ? body.newPassword : "";
    if (!/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(code)
      || newPassword.length < 8 || newPassword.length > 128) {
      return jsonResponse(400, { error: "Invalid request" });
    }

    const { data, error } = await supabase.rpc("consume_chat_password_reset", {
      p_username: username,
      p_code_hash: await sha256(code),
      p_password_hash: await sha256(newPassword),
    });
    if (error) return jsonResponse(500, { error: "Could not reset password" });
    if (!data) return jsonResponse(400, { error: "Code invalid or expired" });
    return jsonResponse(200, { success: true });
  }

  return jsonResponse(400, { error: "Invalid request" });
});