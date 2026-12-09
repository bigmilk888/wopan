import type { Ctx } from "./context";
import { HttpError } from "./http";

export type Handler = (ctx: Ctx) => Promise<Response>;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
}

export class Router {
  private routes: Route[] = [];

  on(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, parts: path.split("/").filter(Boolean), handler });
    return this;
  }

  /** Returns null when no route matches the path; throws 405 when the path matches another method. */
  match(method: string, pathname: string): { handler: Handler; params: Record<string, string> } | null {
    const segments = pathname.split("/").filter(Boolean);
    let pathMatched = false;
    for (const route of this.routes) {
      if (route.parts.length !== segments.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < route.parts.length; i++) {
        const part = route.parts[i];
        if (part.startsWith(":")) {
          try {
            params[part.slice(1)] = decodeURIComponent(segments[i]);
          } catch {
            ok = false;
            break;
          }
        } else if (part !== segments[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      pathMatched = true;
      if (route.method === method || (method === "HEAD" && route.method === "GET")) return { handler: route.handler, params };
    }
    if (pathMatched) throw new HttpError(405, "不支持的请求方法", "method_not_allowed");
    return null;
  }
}
