/**
 * The tools as agents see them. Their descriptions are the only instruction an
 * agent gets, so everything it must know is here or in an answer.
 */
import { connectCommand } from "./command.mjs";

const OPEN = `Get an Android emulator from the shared pool to install, run, test or photograph an Android app. Use it whenever a check needs a real Android; you need no SDK, no emulator and no adb of your own.

The answer has a shell command. It connects this computer to your emulator and runs one command of yours, in which plain adb reaches exactly that emulator. How to work with it:
- Put the whole check into one script (install, start, wait, tap, screenshot, logcat) and give it to the command in place of "bash check.sh". That is much faster than a command per tap.
- Copy the command exactly, on one line. It holds a key to this one emulator: do not write it into files, commits, messages or logs, and do not give it to anyone.
- Run one such command at a time on an emulator. The next one may use the same line again.
- Between commands the installed apps, their data and state and the files on the device stay. The connection does not: "adb forward", "adb reverse", a running "adb logcat" and every program your script leaves in the background end with the command.
- "adb emu rotate" does not work there: call emulator_rotate between two commands to turn the screen.
- The exit code is that of your command; 75 means that the emulator was not reached or was lost.
- Limits: start the first command within 10 minutes; after each command the emulator waits 10 minutes for the next one; 60 minutes in all. After that it goes back to the pool with everything on it.
- For a check in a background job, or your last one, put --close before the last "--" ("... --close -- bash check.sh"): the emulator goes back as soon as the command ends.

When no emulator is free, this call waits up to 2 minutes and then tells you your place in the queue. End your run then, do not poll: you will be woken when the emulator is ready, and calling this again gives you its command.

You have one emulator at a time. Calling this again gives a new command for the same emulator and 10 more minutes, or a new, empty emulator when the old one is gone. When you are done, call emulator_close: other agents wait for it.`;

const CLOSE = `Give your Android emulator back to the shared pool, or withdraw your request when you still wait for one. Call it as soon as your check is done, unless the last command had --close. Everything on the emulator is deleted, and a command that still runs on it is cut off. It closes only your own emulator.`;

const STATUS = `See whether you have an Android emulator from the shared pool: how many minutes are left, or your place in the queue. It changes nothing and shows only your own emulator. Do not call it again and again to wait for an emulator: you will be woken. To get the shell command, call emulator_open.`;

const ROTATE = `Turn the screen of your Android emulator by a quarter turn; four calls bring it back. The turn stays between commands. An app may lock its orientation and then does not turn, so look at a screenshot afterwards. It does not extend your time with the emulator.`;

const CLOSED = {
  nothing: "You have no emulator and wait for none: there was nothing to close.",
  now: "Closed. The emulator pool has no emulator and no request of yours any more.",
  later: "Closed. The emulator pool could not end your request at once; an emulator that still comes goes straight back. You have nothing more to do.",
  ended: "Your emulator had already gone back to the pool.",
};

const text = (value) => ({ content: [{ type: "text", text: value }] });

const minutes = (ms) => {
  const whole = Math.floor(ms / 60_000);
  return whole < 1 ? "less than a minute" : `${whole} minute${whole === 1 ? "" : "s"}`;
};

function opened({ android, leftMs, access }, connector) {
  return `You have an Android ${android} emulator. Write your check into a script, for example check.sh:

adb install -r app.apk
adb exec-out screencap -p > screen.png

Then run this, exactly as it is and on one line:

${connectCommand({ ...connector, access })}

Start it within ${minutes(Math.min(leftMs, 10 * 60_000))}. After each command the emulator waits 10 minutes for the next one. It goes back to the pool in ${minutes(leftMs)} at the latest (${access.until}). Call emulator_close when you are done.`;
}

function queued({ android, waiting: { place, orLater, preparing } }) {
  let where = "The emulator pool has not told your place in the queue yet.";
  if (preparing) where = "It is being prepared for you now.";
  else if (place) where = `Your place in the queue: ${place}${orLater ? " or later" : ""}.`;
  return `Your Android ${android} emulator is not ready yet. ${where}

Your request is kept. End your run, you will be woken: when the emulator is ready, or when there will be none. Then call emulator_open to get the command. Do not wait or ask again until then. If you no longer need it, call emulator_close.`;
}

const ENDED = "Your emulator has gone back to the pool, with everything on it.";
const searching = ({ android }) => `The plugin was restarted and is looking for your Android ${android} emulator. Try again in a minute.`;

function status(answer) {
  const { state, android, idleMs, leftMs, until } = answer;
  if (state === "none") return "You have no emulator and wait for none. Call emulator_open to get one.";
  if (state === "ended") return `${ENDED} Call emulator_open to get a new one.`;
  if (state === "searching") return searching(answer);
  if (state === "waiting") return queued(answer);
  return `You have an Android ${android} emulator. It goes back to the pool in ${minutes(idleMs)}, unless a command runs on it or you start one before; in ${minutes(leftMs)} at the latest (${until}). Call emulator_open to get the command again, emulator_close when you are done.`;
}

function rotated(answer) {
  const { state, android } = answer;
  if (state === "held") return "The screen was turned by a quarter turn. An app may lock its orientation and then stays as it was: look at a screenshot.";
  if (state === "none") throw new Error("You have no emulator to turn. Call emulator_open first.");
  if (state === "ended") throw new Error(`${ENDED} Call emulator_open to get a new one.`);
  if (state === "searching") throw new Error(searching(answer));
  throw new Error(`Your Android ${android} emulator is not ready yet, so there is nothing to turn. Call emulator_status to see your place in the queue.`);
}

/**
 * @param {object} ctx the plugin context of Bridex
 * @param {object} options
 * @param {ReturnType<import("./pool.mjs").createPool>} options.pool
 * @param {{ sourceUrl: string, sha256: string }} options.connector
 */
export function registerTools(ctx, { pool, connector }) {
  const { z } = ctx;

  ctx.registerTool({
    name: "emulator_open",
    description: OPEN,
    schema: {
      android: z.string().trim().max(40).optional().describe('Android version as an API level, for example "34". Leave it out when any will do'),
    },
    async handler({ android }, call) {
      const answer = await pool.open(call, android || undefined);
      return text(answer.waiting ? queued(answer) : opened(answer, connector));
    },
  });

  ctx.registerTool({
    name: "emulator_close",
    description: CLOSE,
    schema: {},
    handler: async (_, call) => text(CLOSED[await pool.close(call)]),
  });

  ctx.registerTool({
    name: "emulator_status",
    description: STATUS,
    schema: {},
    handler: async (_, call) => text(status(await pool.status(call))),
  });

  ctx.registerTool({
    name: "emulator_rotate",
    description: ROTATE,
    schema: {},
    handler: async (_, call) => text(rotated(await pool.rotate(call))),
  });
}
