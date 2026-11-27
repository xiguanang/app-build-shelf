import { createApp } from './server.ts';
import { loadConfig } from './config.ts';
import { Store } from './db.ts';

const config = loadConfig();
const store = new Store(config.dataDir, config.legacySeed);
const server = createApp({ config, store }).listen(config.port, config.host, () => {
  const address = server.address();
  if (address && typeof address !== 'string') {
    console.log(`Listening on port ${address.port}`);
  }
});

server.on('error', (error: Error) => {
  console.error(error.message);
  store.close();
  process.exitCode = 1;
});

server.requestTimeout = config.uploadTimeout;
let closing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  if (closing) return;
  closing = true;
  const deadline = setTimeout(() => { server.closeAllConnections(); }, config.shutdownTimeout);
  deadline.unref();
  server.close(() => { clearTimeout(deadline); store.close(); });
});
