/**
 * The connector: runs next to the agent, brings `adb` to its emulator and runs
 * its command. The connect command (command.mjs) downloads this one file, so it
 * may import `node:` modules only.
 */
console.error("The emulator connector is not part of this version of the plugin yet.");
process.exitCode = 1;
