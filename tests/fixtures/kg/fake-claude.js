#!/usr/bin/env node
// Stands in for claude in the kg local tests: records what it was started
// with, tries the web through the session's proxy, records a session id the
// way the SessionStart hook would, and exits with $FAKE_CLAUDE_EXIT.
const fs = require('fs');
const http = require('http');

const args = process.argv.slice(2);
const mcpFile = args[args.indexOf('--mcp-config') + 1];
const proxy = new URL(process.env.HTTPS_PROXY);
const req = http.request(
  { host: proxy.hostname, port: proxy.port, path: 'http://blocked.example/', headers: { Host: 'blocked.example' } },
  res => {
    res.resume();
    res.on('end', () => {
      fs.writeFileSync(
        process.env.FAKE_CLAUDE_OUT,
        JSON.stringify({ args, env: process.env, mcp: JSON.parse(fs.readFileSync(mcpFile, 'utf8')), mcpFile, web: res.statusCode }),
      );
      if (process.env.FAKE_CLAUDE_SESSION) {
        fs.appendFileSync(process.env.KG_LOCAL_RUN_FILE, `${process.env.FAKE_CLAUDE_SESSION}\n`);
      }
      process.exit(Number(process.env.FAKE_CLAUDE_EXIT || 0));
    });
  },
);
req.end();
