import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

let redirected = false;
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.headers.authorization !== 'Bearer native-test-credential') {
    res.writeHead(401).end(JSON.stringify({error:'Unauthorized'})); return;
  }
  if (req.url === '/redirect') { res.writeHead(302, {Location:'/credential-target'}).end('{}'); return; }
  if (req.url === '/credential-target') { redirected = true; res.end('{"ok":true}'); return; }
  if (req.url === '/summary') { res.end(JSON.stringify({redirected})); return; }
  if (req.url === '/v1/projects') { res.end('{"projects":[{"id":"project","name":"Fixture"}]}'); return; }
  if (req.url === '/v1/sessions/session/messages') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks));
    assert.equal(message.id, 'stable-id');
    assert.equal(message.text, 'A quoted "message" with\na newline');
    assert.deepEqual(message.attachmentIds, []);
    res.end(JSON.stringify({message:{...message,status:'delivered',createdAt:1}})); return;
  }
  res.writeHead(404).end('{}');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  const child = spawn('build/network-checks', [`http://127.0.0.1:${server.address().port}`], {stdio:'inherit'});
  const code = await new Promise((resolve, reject) => { child.once('error',reject); child.once('exit',resolve); });
  assert.equal(code, 0);
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
