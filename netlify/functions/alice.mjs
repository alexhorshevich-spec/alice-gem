// Netlify adapter: reuses the Vercel-style handler from api/index.js.
// Webhook URL for Yandex Dialogs: https://YOUR-SITE.netlify.app/api
import handler from "../../api/index.js";

export default async (request) => {
  let body = {};
  if (request.method === "POST") {
    body = await request.json().catch(() => ({}));
  }

  let status = 200;
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  let payload = null;

  const res = {
    status(code) { status = code; return res; },
    setHeader(name, value) { headers[name] = value; return res; },
    json(data) { payload = data; return res; }
  };

  await handler({ method: request.method, body }, res);
  return new Response(JSON.stringify(payload ?? {}), { status, headers });
};

export const config = { path: "/api" };
