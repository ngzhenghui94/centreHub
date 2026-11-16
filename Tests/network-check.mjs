import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

let redirected = false;
let accepted = 0;
let eventStarted = false;
let eventRequests = 0;
let releaseEvents;
const release = new Promise(resolve => { releaseEvents = resolve; });
const fixtureSession = {id:'retry-session',projectId:'project',provider:'codex',providerSessionId:'fixture',title:'Fixture',hidden:false,status:'idle',ownership:'managed',updatedAt:1,generation:0,cursor:0,messages:[],approvals:[],transcript:[],attachments:[]};
const approvalSession = {...fixtureSession,id:'approval-session',status:'waiting',generation:3,approvals:[{id:'approval',generation:3,title:'Fixture approval',details:{command:'pwd'},choices:['accept','decline','cancel','answer'],expiresAt:4102444800000,status:'pending'}]};
const server = createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.headers.authorization !== 'Bearer native-test-credential') {
    res.writeHead(401).end(JSON.stringify({error:'Unauthorized'})); return;
  }
  if (req.url === '/redirect') { res.writeHead(302, {Location:'/credential-target'}).end('{}'); return; }
  if (req.url === '/credential-target') { redirected = true; res.end('{"ok":true}'); return; }
  if (req.url === '/summary') { res.end(JSON.stringify({redirected,accepted,eventStarted,eventRequests})); return; }
  if (req.url === '/release-events') { releaseEvents(); res.end('{"ok":true}'); return; }
  if (req.url === '/v1/sessions') { res.end(JSON.stringify({sessions:[]})); return; }
  if (req.url === '/v1/status') { res.end('{"version":1,"providers":[],"publicOrigin":null}'); return; }
  if (req.url === '/v1/sessions/approval-session') { res.end(JSON.stringify(approvalSession)); return; }
  if (req.url === '/v1/sessions/approval-session/approvals/approval') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if ('answers' in body && body.choice !== 'answer') { res.writeHead(400).end('{"error":"Answers only apply to questions"}'); return; }
    if (body.choice === 'answer') assert.deepEqual(body.answers, {question:['A','B']});
    res.end('{"ok":true}'); return;
  }
  if (req.url === '/v1/sessions/event-A/events?after=0') {
    eventStarted = true; eventRequests++; await release;
    res.end(JSON.stringify({events:[{id:1,type:'tool',at:1,details:'Only conversation A'}],cursor:1,reset:false})); return;
  }
  if (req.url === '/v1/sessions/event-A' || req.url === '/v1/sessions/event-B') {
    res.end(JSON.stringify({...fixtureSession,id:req.url.endsWith('event-A')?'event-A':'event-B'})); return;
  }
  if (req.url === '/v1/sessions/retry-session') {
    if (accepted) { res.writeHead(503).end('{"error":"Injected refresh failure"}'); return; }
    res.end(JSON.stringify(fixtureSession)); return;
  }
  if (req.url === '/v1/sessions/retry-session/messages') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks)); accepted++;
    res.writeHead(202).end(JSON.stringify({message:{...message,status:'sending',createdAt:1}})); return;
  }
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
