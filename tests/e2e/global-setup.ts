import { setup, teardown } from "../setup/global";

// Start (and later stop) exactly the same test environment as the API tests: test database, app on port 3100,
// e-mail outbox, fault-injecting AI proxy.
export default async function globalSetup() {
  await setup();
  return async () => { await teardown(); };
}
