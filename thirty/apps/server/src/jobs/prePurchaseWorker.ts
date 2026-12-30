import { prisma } from '../db';
import { feature } from '../settings';
import { runPrePurchaseChains, runWelcomeFollowups } from './chains';

/** A row lease survives connection changes and is shared by overlapping deploys. */
function startWorker(key: string, intervalMs: number, work: () => Promise<unknown>) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    const claim = new Date();
    const staleBefore = new Date(claim.getTime() - 10 * 60_000);
    try {
      const rows = await prisma.$queryRaw<{ key: string }[]>`
        INSERT INTO "JobRun" ("key", "ranAt") VALUES (${key}, ${claim})
        ON CONFLICT ("key") DO UPDATE SET "ranAt" = EXCLUDED."ranAt"
        WHERE "JobRun"."ranAt" < ${staleBefore} RETURNING "key"`;
      if (!rows.length) return;
      try { await work(); }
      finally { await prisma.jobRun.deleteMany({ where: { key, ranAt: claim } }); }
    } catch (error) {
      console.warn('[bot-followup-worker] failed', key, (error as Error).name);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  return () => clearInterval(timer);
}

export function startPrePurchaseWorkers() {
  const since = new Date(Date.now() - 24 * 60 * 60_000);
  void Promise.all([
    feature('chain_prepurchase'),
    prisma.user.count({ where: { chainStartedAt: { gte: since } } }),
    prisma.botMessageLog.count({ where: { templateKey: 'how_to_join', dedupeKey: { startsWith: 'how_to_join:auto:' }, status: 'sent', sentAt: { gte: since } } }),
    prisma.setting.findUnique({ where: { key: 'maintenance.welcomeFollowupDec30' }, select: { value: true } }),
  ]).then(([enabled, recentStarts, recentFollowups, revision]) => console.info('[bot-followup-worker] started', JSON.stringify({ enabled, recentStarts, recentFollowups, revision: revision?.value })))
    .catch(() => console.warn('[bot-followup-worker] startup counts unavailable'));

  const stopWelcome = startWorker('bot-welcome-followup', 30_000, async () => {
    const result = await runWelcomeFollowups();
    if (result.due) console.info('[bot-welcome-followup]', JSON.stringify(result));
  });
  const stopChain = startWorker('bot-pre-purchase-chain', 60_000, () => runPrePurchaseChains(undefined, undefined, false));
  return () => { stopWelcome(); stopChain(); };
}
