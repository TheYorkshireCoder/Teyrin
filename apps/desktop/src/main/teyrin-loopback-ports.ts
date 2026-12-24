import type { Server } from "node:net";

/**
 * Ports Teyrin itself listens on over loopback (phone companion, live
 * collaboration bridge, OAuth callbacks). Sandboxed commands that the owner
 * allowed onto the network must still not reach these.
 */
const ports = new Set<number>();

export function trackTeyrinLoopbackServer(server: Server): void {
  let port: number | undefined;
  const remember = () => {
    const address = server.address();
    if (address && typeof address !== "string") {
      port = address.port;
      ports.add(port);
    }
  };
  if (server.listening) remember();
  server.on("listening", remember);
  server.once("close", () => {
    if (port !== undefined) ports.delete(port);
  });
}

export function teyrinLoopbackPorts(): readonly number[] {
  return [...ports].sort((a, b) => a - b);
}
