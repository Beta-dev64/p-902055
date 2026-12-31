import { z } from "npm:zod@3.23.8";
import { notifyOwner } from "npm:@lovable.dev/email-js@0.12.0";
import { corsHeaders, json, serviceClient } from "../_shared/admin.ts";

const MAX_PER_WINDOW = 5;
const WINDOW_MINUTES = 60;

const BodySchema = z.object({
  type: z.enum(["project", "enrollment", "contact"]),
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().max(40).optional().or(z.literal("")),
  company: z.string().trim().max(160).optional().or(z.literal("")),
  budget: z.string().trim().max(80).optional().or(z.literal("")),
  timeline: z.string().trim().max(80).optional().or(z.literal("")),
  service_slug: z.string().trim().max(120).optional().or(z.literal("")),
  program_slug: z.string().trim().max(120).optional().or(z.literal("")),
  message: z.string().trim().max(2000).optional().or(z.literal("")),
}).superRefine((body, ctx) => {
  if (body.type === "contact" && (body.message?.length ?? 0) < 10) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["message"], message: "Enter a message of at least 10 characters" });
  }
});

async function hashIp(ip: string) {
  const data = new TextEncoder().encode(`fuselabs:${ip}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return json({ error: parsed.error.flatten().fieldErrors }, 400);
    }
    const lead = parsed.data;

    const ip =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      req.headers.get("cf-connecting-ip") ||
      "unknown";
    const ipHash = await hashIp(ip);
    const supabase = serviceClient();

    // Hashed-IP quota is the only abuse guard on these public forms.
    const since = new Date(Date.now() - WINDOW_MINUTES * 60_000).toISOString();
    const { count, error: countError } = await supabase
      .from("form_submissions")
      .select("id", { count: "exact", head: true })
      .eq("ip_hash", ipHash)
      .gte("created_at", since);

    if (countError) throw countError;
    if ((count ?? 0) >= MAX_PER_WINDOW) {
      return json(
        { error: "Too many submissions. Please try again in an hour." },
        429,
      );
    }

    const payload = {
      type: lead.type,
      name: lead.name,
      email: lead.email,
      phone: lead.phone || null,
      company: lead.company || null,
      budget: lead.budget || null,
      timeline: lead.timeline || null,
      service_slug: lead.service_slug || null,
      program_slug: lead.program_slug || null,
      message: lead.message || null,
      status: "new",
    };

    const { data: savedLead, error } = await supabase
      .from("leads")
      .insert(payload)
      .select("id")
      .single();
    if (error) throw error;

    await supabase.from("form_submissions").insert({ ip_hash: ipHash, form: payload.type });

    const typeLabel = {
      project: "Project enquiry",
      enrollment: "Academy enrollment",
      contact: "Contact enquiry",
    }[payload.type];
    const notification = await notifyOwner(
      {
        subject: `New FuseLabs ${typeLabel.toLowerCase()}`,
        text: [
          `${typeLabel} received`,
          `Name: ${payload.name}`,
          `Email: ${payload.email}`,
          payload.phone ? `Phone: ${payload.phone}` : null,
          payload.company ? `Company: ${payload.company}` : null,
          payload.service_slug ? `Service: ${payload.service_slug}` : null,
          payload.program_slug ? `Program: ${payload.program_slug}` : null,
          payload.budget ? `Budget: ${payload.budget}` : null,
          payload.timeline ? `Timeline: ${payload.timeline}` : null,
          payload.message ? `\nMessage:\n${payload.message}` : null,
        ].filter(Boolean).join("\n"),
        replyTo: payload.email,
      },
      {
        apiKey: Deno.env.get("LOVABLE_API_KEY"),
        idempotencyKey: `lead-${savedLead.id}`,
      },
    );
    console.log("owner notification", JSON.stringify(notification));

    return json({ success: true, leadId: savedLead.id });
  } catch (error) {
    console.error("submit-lead error", error);
    return json({ error: "Could not submit your request. Please try again." }, 500);
  }
});
