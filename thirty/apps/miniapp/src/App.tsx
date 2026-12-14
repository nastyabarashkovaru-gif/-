import { useCallback, useEffect, useRef, useState } from 'react';
import { DemoPanel } from './ui/DemoPanel';
import { Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { api } from './lib/api';
import { ctx, track } from './lib/analytics';
import { inTelegram, startParam } from './lib/telegram';
import { MeContext, type Me } from './state';
import { ErrorState, Loading, ToastHost, errorText, toast } from './ui';
import { Materials } from './screens/onboarding/Materials';
import { DocScreen } from './screens/onboarding/Docs';
import { RestoreDiscount } from './screens/onboarding/Restore';
import { Tariffs } from './screens/onboarding/Tariffs';
import { Checkout, PaymentWait } from './screens/onboarding/Checkout';
import { TributeEntry, GiftEntry } from './screens/onboarding/Tribute';
import { RegProfile, RegFlow, RegTasks, RegBefore, RegBuddy, RegChats, RegWaiting } from './screens/reg/Registration';
import { StartStep, BuddyModeStep, AboutStep, GoalsStep, PointsStep, PlanStep, ConfirmStep, ReadyScreen } from './screens/reg/Questionnaire';
import { Notifications } from './screens/app/Notifications';
import { Home } from './screens/app/Home';
import { GoalScreen, AddGoalScreen } from './screens/app/Goal';
import { ReportScreen, ReportHistory, ReportView } from './screens/app/Report';
import { Feed, ParticipantScreen } from './screens/app/Feed';
import { Club, MeetingScreen } from './screens/app/Club';
import { BuddyScreen } from './screens/app/Buddy';
import { Profile, CancelFlow, Archive, Upsells, MySubscription, MyQuestionnaire } from './screens/app/Profile';
import { CardScreen, ReviewScreen } from './screens/app/Finale';
import { ComebackScreen, FeedbackScreen, FinaleScreen, ResultCardScreen, TrackersScreen } from './screens/app/Journey';

/** Экран по параметру кнопки бота: m_<log>_<screen> */
const SCREEN_ROUTES: Record<string, string> = {
  welcome: '/tariffs', resume: '/', tariffs: '/tariffs', restore: '/restore', checkout: '/tariffs', reg_profile: '/reg/about', reg_goals: '/reg/goals', reg_buddy: '/reg/buddy',
  home: '/', report: '/report', card: '/cards', review: '/review', buddy: '/buddy', buddy_reports: '/buddy?tab=reports', meeting: '/club', club: '/club', final: '/finale', finale: '/finale', feedback: '/feedback', trackers: '/trackers', comeback: '/comeback', profile: '/profile', support: '/profile',
};

/** Каждый новый месяц участия — свой цвет приложения: фиолетовый, красный, оранжевый, зелёный, синий, розовый, дальше по кругу */
export const THEME_COUNT = 6;
function applyTheme(month: number) {
  document.documentElement.dataset.theme = String(((Math.max(1, month) - 1) % THEME_COUNT) + 1);
}

function initialRoute(me: Me): string {
  const sp = startParam();
  if (sp?.startsWith('pay_')) return `/checkout/wait/${sp.slice(4)}`;
  // Оплатившие через Tribute: своя ссылка; кто уже участвует — экран сам вернёт на главную
  if (sp === 'tribute') return '/tribute';
  if (sp?.startsWith('gift_')) return `/gift/${sp.slice(5)}`;
  // Постоянная ссылка из общего чата ведёт в сообщество даже до заполнения анкеты.
  if (sp === 'club' && (me.membership || me.subscription)) return '/club';
  if (sp?.startsWith('bd_')) {
    sessionStorage.setItem('thirty.buddyToken', sp.slice(3));
    if (me.membership) return '/buddy';
  }
  const m = sp?.match(/^m_[0-9a-f]{32}_([a-z_]+)$/);
  const fromBot = m ? SCREEN_ROUTES[m[1]] : null;
  if (me.membership) {
    // Личный старт (ТЗ 02.11): анкета начинается с «Когда начнём твой челлендж?»
    // После оплаты — сразу в приложение: на главной «Заполни свою анкету» (решение владельца 03.11)
    if (me.membership.status === 'reserved') return fromBot && fromBot.startsWith('/reg') ? fromBot : '/';
    if (fromBot && fromBot !== '/') return fromBot;
    return '/';
  }
  if (me.tributeCheckout) return '/tribute';
  if (fromBot === '/tariffs' || fromBot === '/restore') return fromBot;
  if (me.user.onboardingStage === 'checkout' || me.user.onboardingStage === 'tariffs') return '/tariffs';
  return '/tariffs';
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [start, setStart] = useState<string | null>(null);
  const nav = useNavigate();

  const refresh = useCallback(async () => {
    const m = await api<Me>('/api/me');
    setMe(m);
    // Часовой пояс с телефона: «сегодня» и дедлайн отчёта — по местному времени участницы (05.11)
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz && m.user.timezone !== tz) void api('/api/me', { method: 'PATCH', body: { timezone: tz } }).catch(() => undefined);
    } catch { /* старый браузер без Intl — остаётся время потока */ }
    applyTheme(m.month ?? 1);
    ctx.flowId = m.membership?.flow.id;
    return m;
  }, []);

  useEffect(() => {
    // Ссылка для оплативших до запуска приложения: сначала активируем месяц участия, потом грузим профиль (сразу в анкету)
    const sp = startParam();
    const claim = sp?.startsWith('legacy_')
      ? api<{ ok: boolean; flow?: string; already?: boolean }>('/api/legacy/claim', { body: { code: sp.slice(7) } })
          .then((r) => { if (r.flow) toast('Готово! Доступ активирован — заполни анкету 💜'); })
          .catch((e) => toast(errorText(e)))
      : Promise.resolve();
    claim.then(refresh)
      .then(async (m) => {
        track('app_open', { metadata: { startParam: startParam() ?? undefined } });
        try {
          const { variants } = await api<{ variants: Record<string, string> }>('/api/experiments');
          ctx.variants = variants;
          ctx.variant = Object.entries(variants).map(([k, v]) => `${k}:${v}`).join(',') || undefined;
        } catch {
          /* эксперименты не критичны */
        }
        setStart(initialRoute(m));
      })
      .catch(setError);
  }, [refresh]);

  // Стартовый маршрут применяется один раз: useNavigate меняется при каждой навигации
  const redirected = useRef(false);
  useEffect(() => {
    if (start && !redirected.current) {
      redirected.current = true;
      // Прямой адрес (перезагрузка, ссылка) сохраняем; стартовый маршрут — только для корня или параметра запуска
      const keep = location.pathname !== '/' && !startParam() && (me?.membership || !/^\/(reg|goal|report|feed|rating|club|buddy|profile|cards|final|archive|feedback|trackers|comeback)/.test(location.pathname));
      if (!keep) nav(start, { replace: true });
    }
  }, [start, nav]);

  if (error && (error as { status?: number }).status === 401 && !inTelegram) {
    return (
      <div className="screen" style={{ justifyContent: 'center' }}>
        <div className="state" style={{ color: 'var(--ink)' }}>
          <span className="brand"><b>30</b>дней</span>
          <p>Приложение работает внутри Telegram. Откройте его через бота.</p>
          <a className="btn btn-primary" href="https://t.me/Dney30_bot">Открыть в Telegram</a>
        </div>
      </div>
    );
  }
  if (error) return <div className="screen"><ErrorState error={error} retry={() => location.reload()} /></div>;
  if (!me || !start) return <div className="screen"><Loading /></div>;

  return (
    <MeContext.Provider value={{ me, refresh }}>
      <Routes>
        {/* 31.10: экраны знакомства убраны — приложение сразу открывается на тарифах (знакомство теперь в боте и на лендинге) */}
        <Route path="/welcome" element={<Navigate to="/tariffs" replace />} />
        <Route path="/onboarding/:n" element={<Navigate to="/tariffs" replace />} />
        <Route path="/about/:topic/:i" element={<Navigate to="/tariffs" replace />} />
        <Route path="/materials" element={<Materials />} />
        <Route path="/docs/:kind" element={<DocScreen />} />
        <Route path="/restore" element={<RestoreDiscount />} />
        <Route path="/tariffs" element={me.tributeCheckout ? <Navigate to="/tribute" replace /> : <Tariffs />} />
        <Route path="/checkout/:tariff" element={me.tributeCheckout ? <Navigate to="/tribute" replace /> : <Checkout />} />
        <Route path="/checkout/wait/:paymentId" element={<PaymentWait />} />
        <Route path="/tribute" element={<TributeEntry />} />
        <Route path="/gift/:code" element={<GiftEntry />} />
        <Route path="/reg/profile" element={<RegProfile />} />
        <Route path="/reg/flow" element={<RegFlow />} />
        <Route path="/reg/start" element={<StartStep />} />
        <Route path="/reg/buddy-mode" element={<BuddyModeStep />} />
        <Route path="/reg/about" element={<AboutStep />} />
        <Route path="/reg/goals" element={<GoalsStep />} />
        <Route path="/reg/points/:i" element={<PointsStep />} />
        <Route path="/reg/plan/:i" element={<PlanStep />} />
        <Route path="/reg/confirm" element={<ConfirmStep />} />
        <Route path="/ready" element={<ReadyScreen />} />
        <Route path="/notifications" element={<Notifications />} />
        <Route path="/reg/tasks/:goalId" element={<RegTasks />} />
        <Route path="/reg/before" element={<RegBefore />} />
        <Route path="/reg/buddy" element={<RegBuddy />} />
        <Route path="/reg/chats" element={<RegChats />} />
        <Route path="/reg/waiting" element={<RegWaiting />} />
        <Route path="/" element={me.membership ? <Home /> : <Navigate to="/tariffs" replace />} />
        <Route path="/goal/new" element={<AddGoalScreen />} />
        <Route path="/goal/:id" element={<GoalScreen />} />
        <Route path="/report" element={<ReportScreen />} />
        <Route path="/reports" element={<ReportHistory />} />
        <Route path="/report/:id" element={<ReportView />} />
        <Route path="/feed" element={<Feed />} />
        <Route path="/u/:id" element={<ParticipantScreen />} />
        <Route path="/rating" element={<Navigate to="/feed" replace />} />
        <Route path="/club" element={<Club />} />
        <Route path="/meeting/:id" element={<MeetingScreen />} />
        <Route path="/buddy" element={<BuddyScreen />} />
        <Route path="/profile" element={<Profile />} />
        <Route path="/profile/subscription" element={<MySubscription />} />
        <Route path="/profile/questionnaire" element={<MyQuestionnaire />} />
        <Route path="/cancel" element={<CancelFlow />} />
        <Route path="/archive" element={<Archive />} />
        <Route path="/upsells" element={<Upsells />} />
        <Route path="/cards" element={<CardScreen />} />
        <Route path="/review" element={<ReviewScreen />} />
        <Route path="/final" element={<FinaleScreen />} />
        <Route path="/finale" element={<FinaleScreen />} />
        <Route path="/finale/card" element={<ResultCardScreen />} />
        <Route path="/feedback" element={<FeedbackScreen />} />
        <Route path="/comeback" element={<ComebackScreen />} />
        <Route path="/trackers" element={<TrackersScreen />} />
        <Route path="*" element={<Navigate to={start} replace />} />
      </Routes>
      <DemoPanel />
      <ToastHost />
    </MeContext.Provider>
  );
}
