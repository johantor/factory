// The run's only way out: an HTTPS tunnel to the hosts in ALLOW_HOSTS (comma-separated), port 443.
import { createServer } from 'node:http';
import { connect } from 'node:net';

const allowed = new Set((process.env.ALLOW_HOSTS ?? '').split(',').filter(Boolean));

const server = createServer((request, response) => {
  console.log(`refused ${request.method} ${request.url}`);
  response.writeHead(403).end('factory: only HTTPS to an allowed host leaves this run\n');
});

server.on('connect', (request, client, head) => {
  client.on('error', () => {});
  const [host, port] = (request.url ?? '').toLowerCase().split(':');
  if (!allowed.has(host) || port !== '443') {
    console.log(`refused ${request.url}`);
    client.end('HTTP/1.1 403 Forbidden\r\n\r\nfactory: host not in allowHosts\n');
    return;
  }
  const upstream = connect(443, host, () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.write(head);
    upstream.pipe(client).pipe(upstream);
  });
  upstream.on('error', (error) => {
    console.log(`failed ${host}: ${error.message}`);
    client.destroy();
  });
  client.on('close', () => upstream.destroy());
});

server.listen(8080, () => console.log('ready'));
