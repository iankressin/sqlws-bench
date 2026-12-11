import { mkdir } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

const OPENSSL_TIMEOUT_MS = 30_000;
const CA_VALID_DAYS = 3_650;
const LEAF_VALID_DAYS = 365;
const MAX_CONNECT_HEAD_BYTES = 8 * 1024;
const CONNECT_HEAD_TIMEOUT_MS = 10_000;
const LOOPBACK = "127.0.0.1";
const CONNECT_PREFIX = "CONNECT ";
const HEAD_END = "\r\n\r\n";
const TUNNEL_OPEN = "HTTP/1.1 200 Connection Established\r\n\r\n";
const TUNNEL_REFUSED = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const PROXY_BASIC_AUTH = /^proxy-authorization:[ \t]*basic[ \t]+(\S+)/im;
const PRIVATE_KEY_PEM =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/;
const CERTIFICATE_PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;
const X509_ARGS = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes".split(" ");

interface MitmCa {
  readonly certPath: string;
  readonly keyPath: string;
}

interface FrontOptions {
  readonly httpPort: number;
  readonly tlsPort: number | null;
  readonly allowedAuthorities: ReadonlySet<string>;
  readonly onRefused: (authority: string, proxyUser: string | null) => void;
}

interface Front {
  readonly port: number;
  stop(): Promise<void>;
}

type Head =
  | { readonly kind: "plain" | "partial" }
  | { readonly kind: "connect"; readonly authority: string; readonly proxyUser: string | null };

async function openssl(args: readonly string[]): Promise<string> {
  const proc = Bun.spawn(["openssl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: OPENSSL_TIMEOUT_MS,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`openssl ${args[0] ?? ""} exited with ${exitCode}: ${stderr.trim()}`);
  }
  return stdout;
}

function x509Args(commonName: string, days: number, extensions: readonly string[]): string[] {
  const addExtensions = extensions.flatMap((extension) => ["-addext", extension]);
  return [...X509_ARGS, "-subj", `/CN=${commonName}`, "-days", String(days), ...addExtensions];
}

// The sandbox template trusts this CA, so an existing pair is reused and never regenerated.
export async function ensureMitmCa(cacheDir: string): Promise<MitmCa> {
  const ca = {
    certPath: path.join(cacheDir, "sqlbench-gateway-ca.crt"),
    keyPath: path.join(cacheDir, "sqlbench-gateway-ca.key"),
  };
  const [hasCert, hasKey] = await Promise.all([
    Bun.file(ca.certPath).exists(),
    Bun.file(ca.keyPath).exists(),
  ]);
  if (hasCert && hasKey) return ca;
  await mkdir(cacheDir, { recursive: true });
  const extensions = ["basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign"];
  const args = x509Args("sqlbench gateway CA", CA_VALID_DAYS, extensions);
  await openssl([...args, "-keyout", ca.keyPath, "-out", ca.certPath]);
  return ca;
}

export async function issueLeafCert(
  ca: MitmCa,
  hosts: readonly string[],
): Promise<{ readonly cert: string; readonly key: string }> {
  const subjectAltName = `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`;
  const extensions = [subjectAltName, "extendedKeyUsage=serverAuth", "basicConstraints=CA:FALSE"];
  const args = x509Args("sqlbench gateway", LEAF_VALID_DAYS, extensions);
  // Both PEM blocks go to stdout, so the leaf key never touches the disk.
  const output = ["-keyout", "/dev/stdout", "-out", "/dev/stdout"];
  const pem = await openssl([...args, "-CA", ca.certPath, "-CAkey", ca.keyPath, ...output]);
  const cert = CERTIFICATE_PEM.exec(pem)?.[0];
  const key = PRIVATE_KEY_PEM.exec(pem)?.[0];
  if (cert === undefined || key === undefined) {
    throw new Error("openssl printed no leaf certificate and key for the gateway");
  }
  return { cert, key };
}

function readHead(text: string): Head {
  if (!CONNECT_PREFIX.startsWith(text.slice(0, CONNECT_PREFIX.length))) return { kind: "plain" };
  if (!text.includes(HEAD_END)) return { kind: "partial" };
  const authority = text.slice(CONNECT_PREFIX.length).split(" ", 1)[0] ?? "";
  const basic = PROXY_BASIC_AUTH.exec(text)?.[1];
  const proxyUser =
    basic === undefined ? null : Buffer.from(basic, "base64").toString("latin1").split(":", 1)[0];
  return { kind: "connect", authority: authority.toLowerCase(), proxyUser: proxyUser ?? null };
}

function splice(client: net.Socket, port: number, head: Buffer): void {
  const upstream = net.connect(port, LOOPBACK);
  upstream.write(head);
  client.pipe(upstream);
  upstream.pipe(client);
  // Either side closing or failing tears down the other, so no half-open pipe leaks.
  client.on("close", () => upstream.destroy());
  upstream.on("close", () => client.destroy());
  upstream.on("error", () => client.destroy());
}

function accept(options: FrontOptions, client: net.Socket): void {
  let buffered = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const head = readHead(buffered.toString("latin1"));
    if (head.kind === "partial" && buffered.byteLength <= MAX_CONNECT_HEAD_BYTES) return;
    client.off("data", onData);
    client.setTimeout(0);
    if (head.kind === "plain") {
      splice(client, options.httpPort, buffered);
    } else if (
      head.kind === "connect" &&
      options.tlsPort !== null &&
      options.allowedAuthorities.has(head.authority)
    ) {
      client.write(TUNNEL_OPEN);
      splice(client, options.tlsPort, Buffer.alloc(0));
    } else {
      if (head.kind === "connect") options.onRefused(head.authority, head.proxyUser);
      client.end(TUNNEL_REFUSED);
    }
  };
  client.setTimeout(CONNECT_HEAD_TIMEOUT_MS, () => client.destroy());
  client.on("error", () => client.destroy());
  client.on("data", onData);
}

// Bun.serve can answer a CONNECT but cannot hand over its socket, so this TCP front owns the
// public port and splices each connection to the loopback HTTP or TLS server.
export function startFront(options: FrontOptions): Promise<Front> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    sockets.add(client);
    client.on("close", () => sockets.delete(client));
    accept(options, client);
  });
  const stop = (): Promise<void> => {
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("The gateway front did not bind a TCP port"));
        return;
      }
      resolve({ port: address.port, stop });
    });
  });
}
