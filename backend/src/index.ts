import { createServer } from 'node:http';
import { createApp } from './app.js';
import { createPool, migrate } from './db.js';

const pool = createPool();

// Postgres may still be starting under docker compose — retry briefly.
for (let attempt = 1; ; attempt++) {
  try {
    await migrate(pool);
    break;
  } catch (e) {
    if (attempt >= 30) throw e;
    console.log(`Waiting for database (${attempt})...`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const { app, attachWebSocket } = createApp(pool);
const server = createServer(app);
attachWebSocket(server);
const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => console.log(`Listening on http://localhost:${port}`));
