import { createServer, type Server } from "node:http";
import type { Health } from "./wick";

/** Loopback by default. The sole response schema contains no cards, hints, RPC, or errors. */
export function healthServer(health: () => Health): Server {
  return createServer((request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (request.method !== "GET" || request.url !== "/health") {
      response.writeHead(404);
      response.end();
      return;
    }
    const { online, activeGames, address } = health();
    response.writeHead(online ? 200 : 503, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ online, activeGames, address }));
  });
}
