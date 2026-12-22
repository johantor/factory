import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

createServer((request, response) => {
  // A real site can change tracked files when it starts, such as a lock file.
  if (request.url === '/dirty') appendFileSync('server.mjs', '// touched by the site\n');
  response.writeHead(request.url === '/broken' ? 500 : 200).end('hello');
}).listen(3000);
