import { EthersChain } from "./chain";
import { healthServer } from "./health";
import { Wick } from "./wick";

export async function run(): Promise<void> {
  const port = Number(process.env.WICK_HEALTH_PORT ?? 8789);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid health port");
  const chain = await EthersChain.connect(process.env);
  const wick = new Wick(chain, 3, (code) => console.error(code), 0.5);
  const server = healthServer(() => wick.health());
  let timer: ReturnType<typeof setInterval> | undefined;
  let unwatch: (() => Promise<void>) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    await wick.tick();
    unwatch = await chain.watch(() => {
      void wick.tick();
    });
    timer = setInterval(() => {
      void wick.tick();
    }, 5_000);
  } catch {
    wick.offline();
    server.close();
    chain.close();
    throw new Error("Wick initialization failed");
  }
  let closing = false;
  const close = (): void => {
    if (closing) return;
    closing = true;
    wick.offline();
    clearInterval(timer);
    void (unwatch?.() ?? Promise.resolve())
      .catch(() => {})
      .finally(() => {
        server.close();
        chain.close();
      });
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}
