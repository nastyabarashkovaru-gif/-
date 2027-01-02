import { buildApp } from './app';
import { clock } from './clock';
import { config } from './config';
import { prisma } from './db';
import { seed } from './seed';
import { startScheduler } from './jobs/scheduler';
import { setupBot } from './lib/botSetup';
import { setupAdminBot } from './modules/adminBot';
import { ensureDemoPhotos, restoreDemoClock } from './modules/demo';
import { checkCloudPaymentsKeys } from './payments/cloudpayments';
import { initializeTaskCorrection } from './modules/taskCorrection';
import { checkTributeReadiness } from './modules/tributeBilling';

async function main() {
  // Только для локального просмотра экранов: «сейчас» = DEV_FAKE_NOW
  if (config.NODE_ENV !== 'production' && process.env.DEV_FAKE_NOW) clock.set(process.env.DEV_FAKE_NOW);
  await seed();
  await initializeTaskCorrection().catch(() => console.warn('[task-correction] grant check failed'));
  const app = await buildApp({ logger: true });
  await app.listen({ port: config.PORT, host: '0.0.0.0' });
  void checkTributeReadiness().then((status) => {
    if (status) console.log('[tribute-readiness]', JSON.stringify(status));
  }).catch(() => console.warn('[tribute-readiness] check unavailable'));
  await setupBot();
  void import('./modules/campaignPreview').then((m) => m.sendInitialCampaignPreview()).catch((e) => console.warn('[holiday-preview]', (e as Error).message));
  void import('./modules/campaignPreview').then((m) => m.sendInitialWelcomeVideoPreview()).catch(() => console.warn('[welcome-video-preview] unavailable'));
  // Разовые выдачи доступа по просьбе владелицы
  void import('./modules/grant').then(async ({ giftLinkOnce }) => {
    if (config.NODE_ENV === 'production' && !config.DEMO_MODE && process.env.RAILWAY_SERVICE_NAME === 'thirty') {
      await giftLinkOnce('one-month-for-two-2026-12-07', 'm1', 1, 2);
      await giftLinkOnce('one-month-for-one-2026-12-07', 'm1', 1);
      await giftLinkOnce('one-month-unlimited-five-days-2026-12-08', 'm1', 1, null, 5);
      await giftLinkOnce('one-month-for-one-2026-12-28', 'm1', 1, 1, undefined, true);
    }
    await giftLinkOnce('curly_bob', 'm3', 3);
    await giftLinkOnce('perehod-3m', 'm3', 3, 500);
  }).catch((e) => console.warn('[gift]', e));
  // Группы, ставшие супергруппами, получают новый номер (иначе ссылки, заявки и проверки чата не работают)
  void import('./lib/telegram').then((m) => m.fixMigratedChats()).catch((e) => console.warn('[telegram] migrate', e));
  await setupAdminBot();
  let stopClubBilling: (() => void) | undefined;
  if (config.NODE_ENV === 'production' && !config.DEMO_MODE && process.env.RAILWAY_SERVICE_NAME === 'thirty') {
    void import('./modules/clubChatGrant').then((m) => m.sendInitialRequestedClubChatGrant())
      .then((result) => { if (result) console.log('[club-chat-grant-2027-01-02]', JSON.stringify(result)); })
      .catch(() => console.warn('[club-chat-grant-2027-01-02] failed'));
    void import('./modules/clubChatGrant').then((m) => m.recoverInitiallyRequestedClubChatGrant())
      .then((result) => { if (result) console.log('[club-chat-recovery-2027-01-02]', JSON.stringify(result)); })
      .catch(() => console.warn('[club-chat-recovery-2027-01-02] failed'));
    const { startClubBillingEnforcement, inspectReportedSabinaCharge } = await import('./jobs/clubBillingEnforcement');
    if (config.SCHEDULER) stopClubBilling = startClubBillingEnforcement();
    void inspectReportedSabinaCharge()
      .then((result) => { if (result) console.log('[club-reported-charge-2026-12-29]', JSON.stringify(result)); })
      .catch(() => console.warn('[club-reported-charge-2026-12-29] failed'));
  }
  if (process.env.CHAIN_TEST) {
    const { chainTestUsers } = await import('./modules/chainTest');
    console.log(`[chain-test] режим проверки цепочки включён для: ${[...(await chainTestUsers())].join(', ') || 'никого'}`);
  }
  if (config.DEMO_MODE) {
    await restoreDemoClock().catch((e) => console.warn('[demo] clock', e));
    await ensureDemoPhotos().catch((e) => console.warn('[demo] photos', e));
    void import('./modules/demoAnalytics').then((m) => m.ensureDemoAnalytics()).catch((e) => console.warn('[demo] analytics', e));
  }
  if (config.PAYMENT_PROVIDER === 'cloudpayments' && !config.CP_GATEWAY_CHECKOUT_ON) await checkCloudPaymentsKeys();
  const stopScheduler = config.SCHEDULER ? startScheduler() : undefined;
  const stop = async () => {
    stopClubBilling?.();
    stopScheduler?.();
    await app.close();
    await prisma.$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
