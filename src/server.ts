import "./lib/error-capture";
import { handleSponsorshipAdmin, handleSponsorshipStatus } from "./lib/sponsorship-admin.server.ts";
import { handleSponsorshipRequest } from "./lib/sponsorship.server.ts";
import { handlePayPalRequest } from "./lib/paypal.server";
import { handleDonationRequest } from "./lib/donations.server";

import { consumeLastCapturedError } from "./lib/error-capture";
import { renderErrorPage } from "./lib/error-page";

type ServerEntry = {
  fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> | Response;
};

let serverEntryPromise: Promise<ServerEntry> | undefined;

async function getServerEntry(): Promise<ServerEntry> {
  if (!serverEntryPromise) {
    serverEntryPromise = import("@tanstack/react-start/server-entry").then(
      (m) => (m as { default?: ServerEntry }).default ?? (m as unknown as ServerEntry),
    );
  }
  return serverEntryPromise;
}

function brandedErrorResponse(): Response {
  return new Response(renderErrorPage(), {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function isCatastrophicSsrErrorBody(body: string, responseStatus: number): boolean {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return false;
  }

  if (!payload || Array.isArray(payload) || typeof payload !== "object") {
    return false;
  }

  const fields = payload as Record<string, unknown>;
  const expectedKeys = new Set(["message", "status", "unhandled"]);
  if (!Object.keys(fields).every((key) => expectedKeys.has(key))) {
    return false;
  }

  return (
    fields.unhandled === true &&
    fields.message === "HTTPError" &&
    (fields.status === undefined || fields.status === responseStatus)
  );
}

// h3 swallows in-handler throws into a normal 500 Response with body
// {"unhandled":true,"message":"HTTPError"} — try/catch alone never fires for those.
async function normalizeCatastrophicSsrResponse(response: Response): Promise<Response> {
  if (response.status < 500) return response;
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return response;

  const body = await response.clone().text();
  if (!isCatastrophicSsrErrorBody(body, response.status)) {
    return response;
  }

  console.error(consumeLastCapturedError() ?? new Error(`h3 swallowed SSR error: ${body}`));
  return brandedErrorResponse();
}

export default {
  async fetch(request: Request, env: unknown, ctx: unknown) {
    const path = new URL(request.url).pathname;
    if (path === "/admin/sponsorships" || path === "/api/sponsorship/status") {
      type Context = { waitUntil?(promise: Promise<void>): void };
      const runtime = request as Request & {
        runtime?: { cloudflare?: { env?: unknown; context?: Context } };
        waitUntil?: Context["waitUntil"];
      };
      const bindings = (env ?? runtime.runtime?.cloudflare?.env) as Parameters<
        typeof handleSponsorshipAdmin
      >[1];
      return path === "/admin/sponsorships"
        ? handleSponsorshipAdmin(
            request,
            bindings,
            (ctx as Context | undefined)?.waitUntil?.bind(ctx) ??
              runtime.waitUntil?.bind(request) ??
              runtime.runtime?.cloudflare?.context?.waitUntil?.bind(
                runtime.runtime.cloudflare.context,
              ),
          )
        : handleSponsorshipStatus(request, bindings);
    }
    if (path === "/api/sponsorship") {
      const runtime = (request as Request & { runtime?: { cloudflare?: { env?: unknown } } })
        .runtime;
      return handleSponsorshipRequest(request, env ?? runtime?.cloudflare?.env);
    }
    if (new URL(request.url).pathname.startsWith("/api/paypal/")) {
      const runtime = (request as Request & { runtime?: { cloudflare?: { env?: unknown } } })
        .runtime;
      return handlePayPalRequest(request, env ?? runtime?.cloudflare?.env);
    }
    if (new URL(request.url).pathname.startsWith("/api/donations/")) {
      // Nitro invokes the TanStack server with a single Request. Cloudflare bindings
      // travel on request.runtime.cloudflare.env; direct Worker calls pass env.
      const runtime = (
        request as Request & {
          runtime?: { cloudflare?: { env?: unknown } };
        }
      ).runtime;
      return handleDonationRequest(request, env ?? runtime?.cloudflare?.env);
    }
    try {
      const handler = await getServerEntry();
      const response = await handler.fetch(request, env, ctx);
      return await normalizeCatastrophicSsrResponse(response);
    } catch (error) {
      console.error(error);
      return brandedErrorResponse();
    }
  },
};
