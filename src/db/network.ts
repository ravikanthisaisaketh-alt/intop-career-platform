import dns from "node:dns";
import net from "node:net";

// Some networks (home, college, some servers) resolve a host to both IPv4 and IPv6 addresses but have
// NO working IPv6 route. Node then waits on the dead IPv6 addresses and the database connection fails
// with ETIMEDOUT, even though the database is fine. Prefer IPv4 and do not wait on IPv6.
// Set DATABASE_IPV4_ONLY=off to disable this on networks with good IPv6.
if ((process.env.DATABASE_IPV4_ONLY ?? "").toLowerCase() !== "off") {
  dns.setDefaultResultOrder("ipv4first");
  net.setDefaultAutoSelectFamily(false);
}
