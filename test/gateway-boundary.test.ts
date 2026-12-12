import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { EXPLORATORY_EXEC_CAPS } from "../src/gateway/db-gate.ts";
import {
  type GatewayServer,
  REQUEST_IDLE_TIMEOUT_S,
  startGatewayServer,
  UPSTREAM_BASES,
} from "../src/gateway/server.ts";
import type * as T from "../src/types.ts";
import { isDbId, isTrialToken } from "../src/types.ts";

const SONNET = "claude-sonnet-5-5";
const MS_PER_S = 1_000;
const NS_PER_MS = 1_000_000;
const CLOSE_SLACK_MS = 1_500;
const SILENCE_MS = REQUEST_IDLE_TIMEOUT_S * MS_PER_S + 500;
const A_JSON = `{"type":"message","model":"${SONNET}","content":[],"usage":{"input_tokens":20,"output_tokens":9}}`;

function brand<B extends string>(guard: (raw: string) => raw is B, raw: string): B {
  if (!guard(raw)) throw new Error(`invalid id: ${raw}`);
  return raw;
}

const unused = (): Promise<never> => Promise.reject(new Error("the gateway must not call this"));
const ADAPTER: T.DialectAdapter = {
  dialect: "postgres",
  parseAndValidateSelect: () =>
    Promise.resolve({ ok: false, error: { reason: "writes_or_locks", message: "test parser" } }),
  executeReadOnly: unused,
  explainOnly: unused,
  introspectSchema: unused,
  profileEfficiency: unused,
  evalOnSyntheticInstance: unused,
  close: () => Promise.resolve(),
};

const running: GatewayServer[] = [];
let serial = 0;
afterEach(() => Promise.all(running.splice(0).map((gateway) => gateway.stop())));

async function rig(upstream: () => Response) {
  serial += 1;
  const token = brand(isTrialToken, `trial_${serial.toString(16).padStart(32, "f")}`);
  const gateway = await startGatewayServer({
    clock: { nowNs: () => 0n },
    fetch: () => Promise.resolve(upstream()),
    dialects: () => ADAPTER,
    providerKeys: { anthropic: "real-anthropic" },
    execCaps: EXPLORATORY_EXEC_CAPS,
    upstreamBases: UPSTREAM_BASES,
    mitmCacheDir: null,
  });
  running.push(gateway);
  const registration = {
    token,
    dbId: brand(isDbId, "defog_academic"),
    dialect: "postgres",
    allowedModels: [SONNET],
    accessMode: "live-db",
    queryBudget: 5,
  } as const;
  gateway.registerTrial(registration, () => undefined);
  const llm = (): Promise<Response> =>
    fetch(`http://127.0.0.1:${gateway.port}/llm/${token}/anthropic/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": token },
      body: JSON.stringify({ model: SONNET }),
    });
  return { gateway, token, llm };
}

// Resolves with what the gateway answered once it closes the socket, or "open" after waitMs.
function rawExchange(port: number, sent: string, waitMs: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(sent));
    let answered = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("open");
    }, waitMs);
    socket.on("data", (chunk: Buffer) => (answered += chunk.toString("latin1")));
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(answered === "" ? "closed silently" : (answered.split("\r\n", 1)[0] ?? ""));
    });
  });
}

test(
  "a stalled /db request is cut within the idle bound while a silent model stream completes",
  async () => {
    const silentStream = (): Response => {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          await Bun.sleep(SILENCE_MS);
          controller.enqueue(new TextEncoder().encode(A_JSON));
          controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "application/json" } });
    };
    const { gateway, token, llm } = await rig(silentStream);
    const head = `POST /db/${token}/query HTTP/1.1\r\nHost: gateway\r\nContent-Length: 100\r\n\r\n`;
    const stalled = rawExchange(gateway.port, `${head}{"sql":`, SILENCE_MS + CLOSE_SLACK_MS);
    const startNs = Bun.nanoseconds();
    const elapsedMs = (): number => (Bun.nanoseconds() - startNs) / NS_PER_MS;
    const streamed = llm().then((response) => response.text());
    expect(await stalled).toBe("closed silently");
    expect(elapsedMs()).toBeLessThan(REQUEST_IDLE_TIMEOUT_S * MS_PER_S + CLOSE_SLACK_MS);
    expect(await streamed).toBe(A_JSON);
    expect(elapsedMs()).toBeGreaterThanOrEqual(SILENCE_MS);
  },
  { timeout: 4 * SILENCE_MS },
);
