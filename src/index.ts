import { createCtx } from "./context";
import { relayConfig, type Env } from "./env";
import { errorResponse, HttpError } from "./http";
import { Router } from "./router";
import { registerAdminRoutes } from "./routes/admin";
import { registerAuthRoutes } from "./routes/auth";
import { registerFileRoutes } from "./routes/files";
import { registerOverviewRoutes } from "./routes/overview";
import { registerShareRoutes } from "./routes/share";
import { registerTransferRoutes } from "./routes/transfer";
import { registerUploadStatusRoutes } from "./routes/uploads";

export { ControlPlane } from "./control/do";

const router = new Router();
registerAuthRoutes(router);
registerFileRoutes(router);
registerTransferRoutes(router);
registerShareRoutes(router);
registerOverviewRoutes(router);
registerAdminRoutes(router);
registerUploadStatusRoutes(router);

/** Lets the page talk to the upload relay (if configured) without putting its address in the repo. */
function withRelayCsp(res: Response, env: Env): Response {
  const relay = relayConfig(env);
  const csp = res.headers.get("Content-Security-Policy");
  if (!relay || !csp || !csp.includes("connect-src 'self'")) return res;
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", csp.replace("connect-src 'self'", `connect-src 'self' ${relay.url}`));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const ctx = createCtx(env, request, exec);
    const { pathname } = ctx.url;
    if (!pathname.startsWith("/api/") && !pathname.startsWith("/b/")) {
      // Static UI. Security headers for it come from public/_headers.
      const res = await env.ASSETS.fetch(request);
      return pathname === "/" || pathname === "/index.html" ? withRelayCsp(res, env) : res;
    }
    try {
      if (request.method === "OPTIONS") throw new HttpError(405, "不支持跨域请求", "method_not_allowed");
      const match = router.match(request.method, pathname);
      if (!match) throw new HttpError(404, "接口不存在", "not_found");
      ctx.params = match.params;
      return await match.handler(ctx);
    } catch (error) {
      return errorResponse(error);
    }
  },
} satisfies ExportedHandler<Env>;
