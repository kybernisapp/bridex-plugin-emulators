/**
 * An `adb` for the tests: a server, and clients that talk to it, as processes
 * of their own. "The device answers" means that bytes went through the server,
 * the connector's tunnel and the fake gateway and came back.
 *
 * Every start is written with its arguments and environment to `calls` in the
 * folder $1; `server` there says how the server behaves: "ends", "mute" or "".
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";

const [dir, ...args] = process.argv.slice(2);
appendFileSync(join(dir, "calls"), `${JSON.stringify({ args, env: process.env, pid: process.pid })}\n`);
const how = existsSync(join(dir, "server")) ? readFileSync(join(dir, "server"), "utf8") : "";

function serve(port) {
  if (how === "ends") process.exit(3);
  if (how === "mute") return void setInterval(() => {}, 1000);
  const devices = new Map();
  const answers = {
    devices: async () => "List of devices attached\n",
    connect: async (serial) => {
      if (devices.has(serial)) return "already connected\n";
      const [host, to] = serial.split(":");
      const socket = connect(to, host);
      devices.set(serial, socket);
      socket.on("error", () => {});
      socket.on("close", () => devices.delete(serial));
      return "connected\n";
    },
    disconnect: async (serial) => {
      devices.get(serial)?.destroy();
      devices.delete(serial);
      return "disconnected\n";
    },
    /** The fake device sends everything back. */
    shell: (serial, text) =>
      new Promise((resolve) => {
        const socket = devices.get(serial);
        if (!socket) return resolve(null);
        let got = "";
        const hear = (bytes) => {
          got += bytes;
          if (got.length < text.length) return;
          socket.off("data", hear);
          resolve(`${got}\n`);
        };
        socket.on("data", hear);
        socket.write(text);
      }),
  };
  createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", async (bytes) => {
      const [name, ...rest] = JSON.parse(bytes);
      socket.end(JSON.stringify(await answers[name](...rest)));
    });
  }).listen(port, "127.0.0.1");
}

function ask(...question) {
  const port = /^tcp:127\.0\.0\.1:(\d+)$/.exec(process.env.ADB_SERVER_SOCKET)?.[1];
  if (!port) process.exit(9);
  const socket = connect(port, "127.0.0.1", () => socket.write(JSON.stringify(question)));
  let text = "";
  socket.on("data", (bytes) => (text += bytes));
  socket.on("error", () => process.exit(1));
  socket.on("end", () => {
    const answer = JSON.parse(text);
    process.stdout.write(answer ?? "");
    process.exitCode = answer === null ? 1 : 0;
  });
}

const words = [...args];
let serial = process.env.ANDROID_SERIAL;
let port;
while (words[0]?.startsWith("-")) {
  const option = words.shift();
  if (option === "-s") serial = words.shift();
  if (option === "-P") port = Number(words.shift());
}
if (words[0] === "wait-for-device") words.shift();
if (words[0] === "version") console.log("Android Debug Bridge version 1.0.41");
else if (words[0] === "nodaemon") serve(port);
else if (words[0] === "shell") ask("shell", serial, words.slice(1).join(" "));
else if (["devices", "connect", "disconnect"].includes(words[0])) ask(...words);
else {
  console.log(`passed on: ${JSON.stringify(args)}`);
  process.exitCode = 4;
}
