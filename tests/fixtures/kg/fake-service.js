// Stands in for dist/index.js in the kg service tests: listens where the real
// service would, answers /healthz, and logs the settings it was started with.
const http = require('http');
const env = process.env;
console.log(
  'fake-service env ' +
    JSON.stringify({
      VAULT_PATH: env.VAULT_PATH,
      PORT: env.PORT,
      HOST: env.HOST,
      OLLAMA_URL: env.OLLAMA_URL,
      OLLAMA_MODEL: env.OLLAMA_MODEL,
      OLLAMA_EMBED_MODEL: env.OLLAMA_EMBED_MODEL,
      OLLAMA_API_KEY: env.OLLAMA_API_KEY ?? null,
      OLLAMA_EMBED_URL: env.OLLAMA_EMBED_URL ?? null,
      OLLAMA_EMBED_API_KEY: env.OLLAMA_EMBED_API_KEY ?? null,
    }),
);
http
  .createServer((req, res) => {
    if (req.url === '/healthz') res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}');
    else res.writeHead(404).end();
  })
  .listen(Number(env.PORT), env.HOST);
