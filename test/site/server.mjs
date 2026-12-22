import { createServer } from 'node:http';

createServer((request, response) => {
  response.writeHead(request.url === '/broken' ? 500 : 200).end('hello');
}).listen(3000);
