import { jobLabel } from "./format";
import { getLive, isActive, trackJob } from "./live";
import { errorMessage, toast } from "./toast";
import type { JobType } from "./types";

/** Start an engine job: track it in the live store and tell the user what happened. */
export async function startJob(type: JobType, call: () => Promise<{ jobId: string; warning?: string }>): Promise<string | null> {
  const busy = Object.values(getLive().jobs).find((j) => isActive(j.job));
  try {
    const r = await call();
    // the job may already have finished (e.g. engine missing) before this response arrived
    const known = getLive().jobs[r.jobId];
    trackJob(r.jobId, type);
    const label = jobLabel({ type });
    if (known && !isActive(known.job)) {
      /* the finish toast was already shown */
    } else if (busy) toast.info(`${label} queued`, `It starts after the running ${jobLabel(busy.job).toLowerCase()} finishes.`);
    else toast.info(`${label} started`);
    if (r.warning) toast.warn("Some groups will be skipped", r.warning);
    return r.jobId;
  } catch (err) {
    toast.error(`Could not start ${jobLabel({ type }).toLowerCase()}`, errorMessage(err));
    return null;
  }
}
