import type { HerdrWorkerStatus } from "@opencode/client/promise"

/**
 * What a worker is doing, as every list of agents shows it.
 * - `working`: green.
 * - `done`: orange. It ended its task and has nothing else to do.
 * - `waiting`: red. It stopped until the user answers a permission request or a question.
 * - `stopped`: red. Its task failed or was interrupted.
 * - `idle`: gray. It has not been given a task, or runs only once per task.
 */
export type AgentStatus = "working" | "done" | "waiting" | "stopped" | "idle"

/**
 * The status a worker shows. `waiting` is true while its session has a permission request or a form for the user. The
 * server names the states of a worker with a session; one in an hc terminal reports what hc does, in hc's words.
 */
export function agentStatus(worker: HerdrWorkerStatus, waiting: boolean): AgentStatus {
  if (waiting) return "waiting"

  const status = worker.status.toLowerCase()

  if (/error|fail|crash|dead|exit|stop/.test(status)) return "stopped"

  if (/block|wait|input|permission|question/.test(status)) return "waiting"

  if (/run|work|busy|think|active/.test(status)) return "working"

  if (/done|finish|complete/.test(status)) return "done"

  return "idle"
}

/** The worker's name for the user. An id is an internal word such as `critic`, so it reads as a name. */
export function agentName(worker: Pick<HerdrWorkerStatus, "id" | "name">) {
  return worker.name?.trim() || worker.id.charAt(0).toUpperCase() + worker.id.slice(1)
}
