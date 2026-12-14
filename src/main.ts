// Render Workflows entry: importing this file registers the "computer" task.
// One run = one Computer task on ullmapi; the instance keeps /work for the whole task.
import { task, type TaskContext } from "@renderinc/sdk/workflows";
import { runSession, type SessionInput } from "./runner.ts";

task(
  { name: "computer", timeoutSeconds: 3600, plan: "flex" },
  async function computer(_ctx: TaskContext, input: SessionInput) {
    return runSession(input);
  }
);
