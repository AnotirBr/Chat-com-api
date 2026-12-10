/**
 * Cloudflare Worker (Grátis) — Proxy CORS para GitHub OAuth Device Flow
 * Permite login 1-clique "Autorizar no GitHub" direto do GitHub Pages.
 * Faça deploy em https://dash.cloudflare.com -> Workers -> Create Worker
 */
export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Accept'
        }
      });
    }
    const url = new URL(request.url);
    const target = url.pathname === '/token'
      ? 'https://github.com/login/oauth/access_token'
      : 'https://github.com/login/device/code';

    const body = await request.text();
    const ghRes = await fetch(target, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body
    });
    const text = await ghRes.text();
    return new Response(text, {
      status: ghRes.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
};
