// One Computer task inside its own container on a node (see node.ts). The task's token arrives in
// SESSION_JSON and is removed before any command runs, so commands cannot read it.
import { runSession, type SessionInput } from "./runner.ts";

const input = JSON.parse(process.env.SESSION_JSON ?? "{}") as SessionInput;
delete process.env.SESSION_JSON;
runSession(input).then(
  (r) => console.log(`session ended: ${r.reason}, ${r.jobs} commands`),
  (err) => {
    console.error("session failed:", err);
    process.exit(1);
  }
);
