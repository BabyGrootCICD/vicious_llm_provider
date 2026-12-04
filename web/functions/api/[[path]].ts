// Cloudflare Pages Function: /api/* -> the zero-cost gateway (see web/lib/proxy.ts).
import { handleProxy, type ProxyEnv } from '../../lib/proxy.ts';

export const onRequest = (context: { request: Request; env: ProxyEnv }): Promise<Response> =>
  handleProxy(context.request, context.env);
