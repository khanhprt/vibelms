import { MESSAGE } from '../shared/constants.js';
import { settingsStore } from '../shared/settings-store.js';
import { nextLessonDelayMs, waitClickDelay } from '../shared/delays.js';
import { syncCourseStatusPanel } from './course-status-panel.js';
import { markAutoResumeAfterLogin, rememberCurrentActivity, resumeLowestProgressCourse, finishCourseAndResume, stopAutoResume, wasQuizOrForumInitiallyCompleted, isCurrentActivityLastInCourseSnapshot, hasCurrentCourseActivitySnapshot } from './auto-resume.js';
import { forumRequiresTask, isCurrentForumCompleted, mountForumHelper } from './forum-helper.js';
import { mountQuizExtractor } from './quiz-extractor.js';
import { ensureLearningSession, finishLearningSession, recordLessonFailure } from '../shared/run-log.js';
import { logActivity } from './activity-log.js';

// Forum và quiz completion đến từ trạng thái riêng, không phải video timer.
const needsManualAction = () =>
  wasQuizOrForumInitiallyCompleted() ||
  location.pathname.startsWith('/mod/quiz/') ||
  (location.pathname.startsWith('/mod/forum/') && forumRequiresTask());
const ACTIVITY_NAVIGATION_KEY = 'vernal:activity-navigation-pending';
// Nhịp canh xem click Next có thực sự dẫn tới chuyển trang hay không.
const ADVANCED_GUARD_MS = 5_000;
const manualCompletionSelector = '[data-region="activity-information"] [data-action="toggle-manual-completion"]';
const activityNavigationSelector = [
  '#next-activity-link', '#prev-activity-link', 'a[rel="next"]', 'a[rel="prev"]',
  '.activity-navigation a', '[data-region="activity-navigation"] a',
].join(', ');

// Nút "Hoạt động tiếp theo" chỉ dùng được khi còn trong DOM và không bị khóa.
// Trả về chính phần tử đó, hoặc undefined khi không còn gì để bấm.
function usableNextButton(provider) {
  const button = provider.findNextButton(document);
  if (!button || button.disabled || button.isConnected === false) return undefined;
  if (button.getAttribute?.('aria-disabled') === 'true') return undefined;
  return button;
}

export function createLearningController(provider) {
  const loginFlowKey = 'vernal:login-flow';
  let loginInProgress = false;
  let loginSubmitted = false;
  let loginRedirected = false;
  let observer;
  let coursePanelTimer;
  let coursePanelSynced = false;
  let coursePanelCardCount = -1;
  let nextLessonTimer;
  let nextLessonSource;
  let nextLessonStartedAt;
  let nextLessonWaitMs;
  let completionTimer;
  let checkingCompletion = false;
  let advancing = false;
  let activityState = { url: location.href, completed: false, advanced: false };
  let advancedGuardTimer;
  let quizCleanup;
  let quizMounted = false;
  let enabled = true;
  let rememberedActivityUrl;
  let skippedInitiallyCompletedUrl;
  let removeNextClickListener;

  function rememberActivityNavigation() {
    sessionStorage.setItem(ACTIVITY_NAVIGATION_KEY, JSON.stringify({
      source: location.href,
      startedAt: Date.now(),
    }));
  }

  // Ghi nhận cả thao tác người dùng tự bấm Next. Khi Moodle đưa tới trang cuối không
  // có điều hướng, document mới vẫn biết đây là một lần chuyển activity hợp lệ.
  function observeNextActivityClicks() {
    if (removeNextClickListener || typeof document.addEventListener !== 'function') return;
    const onClick = (event) => {
      const button = usableNextButton(provider);
      const target = event.target;
      if (button && (target === button || button.contains?.(target))) rememberActivityNavigation();
    };
    document.addEventListener('click', onClick, true);
    removeNextClickListener = () => document.removeEventListener('click', onClick, true);
  }

  // Một vài trang cuối trên PTTC1 chỉ xuất hiện sau khi nút Next được bấm, nhưng lại
  // không có bất kỳ thanh điều hướng activity nào. Đây là trang đích kết thúc course,
  // không phải một Forum/Quiz mới để xử lý.
  function finishOnTerminalNavigationDestination() {
    try {
      const pending = JSON.parse(sessionStorage.getItem(ACTIVITY_NAVIGATION_KEY) || 'null');
      if (!pending?.source || pending.source === location.href || location.origin !== new URL(pending.source).origin)
        return false;
      sessionStorage.removeItem(ACTIVITY_NAVIGATION_KEY);
      // Quiz/forum must finish their own task even when navigation has not rendered.
      if (needsManualAction() && !wasQuizOrForumInitiallyCompleted()) return false;
      if (location.pathname.startsWith('/mod/resource/')) return false;
      if (usableNextButton(provider) || document.querySelector(activityNavigationSelector)) return false;
      if (document.querySelector(manualCompletionSelector)) return false;
      logActivity('info', 'Trang đích sau Next không còn điều hướng activity — kết thúc course', location.pathname);
      settingsStore.get().then(settings => {
        if (!enabled) return;
        const started = finishCourseAndResume({ resume: settings.autoResumeCourse });
        activityState.courseFinished = started;
        activityState.returningToCourses = started && settings.autoResumeCourse;
        logActivity('success', 'Đã nhận diện trang cuối course không có nút điều hướng');
      });
      return true;
    } catch {
      sessionStorage.removeItem(ACTIVITY_NAVIGATION_KEY);
      return false;
    }
  }

  function rememberCurrentActivityIfNeeded() {
    if (!location.pathname.startsWith('/mod/') || rememberedActivityUrl === location.href) return;
    rememberedActivityUrl = location.href;
    rememberCurrentActivity();
  }

  function startLearningLog() {
    // Logging failures must not stop course selection or activity navigation.
    return ensureLearningSession().catch(error => {
      console.warn('Cannot start learning log:', error.message || String(error));
    });
  }

  async function allowedHere() {
    const { allowedDomains } = await settingsStore.get();
    return allowedDomains.length === 0 || allowedDomains.includes(location.hostname);
  }

  async function refreshActivityState() {
    rememberCurrentActivityIfNeeded();
    if (activityState.url !== location.href) {
      clearTimeout(nextLessonTimer);
      clearTimeout(advancedGuardTimer);
      nextLessonSource = undefined;
      activityState = { url: location.href, completed: false, advanced: false };
      logActivity('info', 'Chuyển trang', `${location.hostname}${location.pathname}`);
    }
    const state = activityState;
    if (location.pathname.startsWith('/mod/forum/') && forumRequiresTask()) {
      state.completed = await isCurrentForumCompleted();
    } else if (location.pathname.startsWith('/mod/quiz/')) {
      // Finish/submit/confirm clicks only indicate progress, not successful submission.
      state.completed = location.pathname.endsWith('/review.php') &&
        Boolean(new URLSearchParams(location.search).get('attempt'));
    }
    return state;
  }

  async function nextLesson(automatic = false) {
    if (!enabled) {
      logActivity('warn', 'Không chuyển bài: công tắc nguồn đang tắt');
      return { ok: false, reason: 'extension-disabled' };
    }
    if (advancing) return { ok: false, reason: 'navigation-in-progress' };
    advancing = true;
    try {
      const state = await refreshActivityState();
      if (!automatic && !needsManualAction()) state.completed = true;
      if (!state.completed || state.advanced) return { ok: false, reason: 'activity-incomplete' };
      if (!(await allowedHere())) {
        logActivity('warn', 'Domain không nằm trong danh sách cho phép', location.hostname);
        return { ok: false, reason: 'domain-not-allowed' };
      }
      await waitClickDelay(automatic ? state.waitedMs || 0 : 0);
      await refreshActivityState();
      const settings = await settingsStore.get();
      if (!enabled || state !== activityState || state.url !== location.href || !state.completed)
        return { ok: false, reason: 'activity-changed' };
      if (automatic && !settings.autoNextLesson) return { ok: false, reason: 'auto-next-disabled' };
      if (!(await allowedHere())) return { ok: false, reason: 'domain-not-allowed' };
      if (!enabled || state !== activityState || state.url !== location.href || !state.completed)
        return { ok: false, reason: 'activity-changed' };
      if (!(await markManualCompletion(state, automatic)))
        return { ok: false, reason: 'manual-completion-pending' };
      // Trên trang /mod/ không còn "Hoạt động tiếp theo" nghĩa là đã ở cuối khóa.
      // Dò lại sau nhịp chờ để tránh kết luận khi Moodle chưa dựng xong khối điều hướng.
      let button = usableNextButton(provider);
      if (!button && location.pathname.startsWith('/mod/')) {
        await waitClickDelay();
        if (!enabled || state !== activityState || state.url !== location.href || !state.completed)
          return { ok: false, reason: 'activity-changed' };
        button = usableNextButton(provider);
        if (!button) {
          // Khi có snapshot danh sách course, chỉ activity cuối mới được phép kết
          // thúc course. Áp dụng cho mọi module, không riêng quiz/forum.
          if (hasCurrentCourseActivitySnapshot() && !isCurrentActivityLastInCourseSnapshot()) {
            logActivity(
              'warn',
              'Không có Next nhưng activity chưa phải bài cuối theo danh sách course',
              location.pathname,
            );
            return { ok: false, reason: 'next-missing-before-course-end' };
          }
          const started = finishCourseAndResume({ resume: settings.autoResumeCourse });
          if (started) {
            state.advanced = true;
            state.courseFinished = true;
            state.returningToCourses = settings.autoResumeCourse;
          }
          logActivity(
            'info',
            'Đã hết hoạt động trong khóa',
            settings.autoResumeCourse ? 'Đang quay về danh sách khóa học' : 'Đã kết thúc khóa',
          );
          return { ok: started, reason: settings.autoResumeCourse ? 'returning-to-courses' : 'course-finished' };
        }
      }
      if (!button) {
        if (!state.navigationErrorLogged) {
          state.navigationErrorLogged = true;
          logActivity('error', 'Không tìm thấy nút "Hoạt động tiếp theo"', location.pathname);
          await recordLessonFailure('Next activity link is missing or unavailable', {stage: 'activity-navigation'});
        }
        return { ok: false };
      }
      // Cờ `advanced` chỉ được xoá khi URL đổi. Nếu click không dẫn tới chuyển
      // trang (Moodle chặn, nút không gắn handler, điều hướng bị huỷ) thì cờ kẹt
      // vĩnh viễn và mọi lần Next sau đều bị chặn ở nhánh 'activity-incomplete'
      // mà không log gì. Hẹn giờ canh: URL không đổi sau một nhịp thì coi như
      // click hỏng và mở lại để lần tới thử tiếp.
      clearTimeout(advancedGuardTimer);
      advancedGuardTimer = setTimeout(() => {
        if (activityState.advanced && activityState.url === location.href) {
          activityState.advanced = false;
          logActivity('warn', 'Bấm "Hoạt động tiếp theo" nhưng trang không chuyển — sẽ thử lại');
        }
      }, ADVANCED_GUARD_MS);
      state.advanced = true;
      rememberActivityNavigation();
      button.click();
      logActivity('success', 'Đã bấm "Hoạt động tiếp theo"', location.pathname);
      return { ok: true };
    } catch (error) {
      logActivity('error', 'Lỗi khi chuyển bài', error.message || String(error));
      await recordLessonFailure(error.message || String(error), {stage: 'activity-navigation'});
      return {ok: false, reason: 'navigation-failed'};
    } finally {
      advancing = false;
    }
  }

  // Dùng chung cho mọi module, sau khi xử lý xong nội dung và trước cả Next/kết thúc khóa.
  // Chỉ bấm mark-done; mark-undone là xác nhận Moodle đã lưu, không được bấm lại.
  async function markManualCompletion(state, automatic = false) {
    const controls = () => [...document.querySelectorAll(manualCompletionSelector)];
    const button = controls().find(control => control.getAttribute('data-toggletype') === 'manual:mark-done');
    if (!button) return true;
    const cmid = button.getAttribute('data-cmid');
    const canContinue = async () => {
      const settings = await settingsStore.get();
      return enabled && state === activityState && state.url === location.href &&
        (!automatic || settings.autoNextLesson) && await allowedHere();
    };
    if (!(await canContinue()) || button.isConnected === false || button.disabled ||
      button.getAttribute('aria-disabled') === 'true') return false;
    button.click();
    // Moodle cập nhật nút qua AJAX; nhịp click có thể bằng 0 nên phải đợi trạng thái thật.
    for (let attempt = 0; attempt < 40; attempt++) {
      if (!(await canContinue())) return false;
      const confirmed = controls().some(control =>
        control.getAttribute('data-cmid') === cmid &&
        control.getAttribute('data-toggletype') === 'manual:mark-undone');
      if (confirmed) {
        logActivity('success', 'Moodle đã ghi nhận đánh dấu hoàn thành', location.pathname);
        await waitClickDelay();
        return canContinue();
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    logActivity('warn', 'Chưa xác nhận được đánh dấu hoàn thành — giữ lại hoạt động hiện tại', location.pathname);
    return false;
  }

  async function checkActivityCompletion() {
    if (!enabled || checkingCompletion) return;
    checkingCompletion = true;
    try {
      const state = await refreshActivityState();
      const settings = await settingsStore.get();
      if (enabled && state === activityState && state.completed && settings.autoNextLesson)
        await nextLesson(true);
    } finally {
      checkingCompletion = false;
    }
  }

  // Không đợi video kết thúc: cứ phát (nếu có), đợi theo cài đặt rồi bấm "Hoạt động Tiếp theo".
  // Moodle có thể thay thế <video> khi chuyển activity nên huỷ lịch cũ trước khi hẹn lại.
  async function scheduleNextLesson(source) {
    const settings = await settingsStore.get();
    if (!enabled || needsManualAction()) return;
    if (!settings.autoNextLesson) {
      clearTimeout(nextLessonTimer);
      nextLessonSource = undefined;
      return;
    }
    const state = activityState;
    if (state.completed || state.advanced) return;
    const isDocument = location.pathname.startsWith('/mod/resource/');
    const documentSeconds = Number(settings.documentViewSeconds ?? 30);
    const waitMs = isDocument
      ? Math.min(3600, Math.max(1, Number.isFinite(documentSeconds) ? documentSeconds : 30)) * 1000
      : nextLessonDelayMs(settings.nextLessonDelaySeconds);
    if (nextLessonSource === source && nextLessonWaitMs === waitMs) return;
    clearTimeout(nextLessonTimer);
    if (nextLessonSource !== source) nextLessonStartedAt = Date.now();
    nextLessonSource = source;
    nextLessonWaitMs = waitMs;
    logActivity('info', `${isDocument ? 'Xem tài liệu, chuyển bài' : 'Hẹn chuyển bài'} sau ${Math.round(waitMs / 1000)} giây`, location.pathname);
    nextLessonTimer = setTimeout(() => {
      nextLessonTimer = undefined;
      if (!enabled || state !== activityState || state.url !== location.href) return;
      state.completed = true;
      state.waitedMs = waitMs;
      checkActivityCompletion();
    }, Math.max(0, waitMs - (Date.now() - nextLessonStartedAt)));
  }

  async function startAutoResume() {
    logActivity('info', 'Bấm "Bắt đầu học tiếp"');
    if (!(await allowedHere())) {
      logActivity('warn', 'Domain không cho phép tự động học', location.hostname);
      return { ok: false, reason: 'domain-not-allowed' };
    }
    startLearningLog();
    if (activityState.courseFinished) {
      logActivity('info', 'Khóa đã kết thúc — đang quay về danh sách khóa học');
      if (!activityState.returningToCourses)
        activityState.returningToCourses = finishCourseAndResume({ resume: true });
      return { ok: activityState.returningToCourses, returningToCourses: true };
    }
    if (location.pathname.startsWith('/mod/')) {
      logActivity('info', 'Tiếp tục hoạt động đang mở', location.pathname);
      stopAutoResume();
      if (!enabled) return { ok: false, reason: 'extension-disabled' };
      mountActivityHelpers();
      await watchCurrentVideo();
      await checkActivityCompletion();
      return { ok: true, resumedCurrentActivity: true };
    }
    if (location.pathname === '/course/view.php') {
      logActivity('info', 'Đang tìm hoạt động trong khóa hiện tại', location.pathname);
      const started = resumeLowestProgressCourse({ startIfIdle: true });
      return { ok: true, resumedCurrentCourse: true, waitingForActivities: !started };
    }
    logActivity('info', 'Đang tìm khóa có tiến độ thấp nhất', location.pathname);
    markAutoResumeAfterLogin();
    resumeLowestProgressCourse();
    return { ok: true };
  }

  // iframe cùng origin chưa nạp xong thì contentDocument rỗng — thử dò lại khi nó load.
  function watchFrameLoad(frame) {
    if (frame.dataset.vernalFrameWatch) return;
    frame.dataset.vernalFrameWatch = 'true';
    frame.addEventListener('load', () => watchCurrentVideo(), { once: true });
  }

  async function watchCurrentVideo() {
    if (!enabled) return;
    if (needsManualAction()) {
      clearTimeout(nextLessonTimer);
      nextLessonSource = undefined;
      return;
    }
    const { autoPlayVideo } = await settingsStore.get();
    if (!(await allowedHere())) return;

    // Document activities must schedule navigation even without a working player.
    await refreshActivityState();
    if (location.pathname.startsWith('/mod/')) await scheduleNextLesson(document.body);
    if (!autoPlayVideo) return;

    // Phát video nếu trang có: thẻ <video>, hoặc iframe cùng origin, hoặc player ngoài.
    const video = provider.findVideo(document);
    if (video) {
      video.muted = true;
      if (video.paused)
        video.play().then(
          () => logActivity('info', 'Đang tự phát video', location.pathname),
          (error) => {
            if (activityState.videoErrorLogged) return;
            activityState.videoErrorLogged = true;
            logActivity('error', 'Không tự phát được video', error.message || String(error));
            recordLessonFailure(error.message || String(error), {stage: 'video-playback'});
          },
        );
    } else {
      const frame = provider.findVideoFrame?.(document);
      if (frame) watchFrameLoad(frame);
    }
  }

  async function loginWithSavedCredentials() {
    if (loginInProgress || loginSubmitted) return { ok: false, reason: 'login-in-progress' };
    loginInProgress = true;
    try {
      const settings = await settingsStore.get();
      const canUseLoginPage =
        provider.isLoginPage?.(location) ||
        (location.pathname === '/login/logout.php' && sessionStorage.getItem(loginFlowKey));
      if (!canUseLoginPage) return { ok: false, reason: 'login-page-missing' };
      if (!settings.pttc1Username) {
        logActivity('warn', 'Chưa lưu tài khoản PTTC1 nên không thể tự đăng nhập');
        return { ok: false, reason: 'username-missing' };
      }
      if (!settings.pttc1Password) {
        logActivity('warn', 'Chưa lưu mật khẩu PTTC1 nên không thể tự đăng nhập');
        return { ok: false, reason: 'password-missing' };
      }
      if (!(await allowedHere())) {
        logActivity('warn', 'Domain không cho phép tự đăng nhập', location.hostname);
        return { ok: false, reason: 'domain-not-allowed' };
      }
      const sourceUrl = location.href;
      await waitClickDelay();
      if (!enabled || sourceUrl !== location.href) return { ok: false, reason: 'login-page-changed' };
      const logout = provider.findLoginLogoutButton?.(document);
      if (logout) {
        if (!logout.isConnected) return { ok: false, reason: 'logout-button-missing' };
        logActivity('info', 'Đang đăng xuất để đăng nhập lại bằng tài khoản đã lưu');
        stopAutoResume();
        sessionStorage.setItem(loginFlowKey, 'login');
        loginSubmitted = true;
        logout.click();
        return { ok: true, loggingOut: true };
      }
      logActivity('info', 'Đang gửi biểu mẫu đăng nhập tự động');
      // Provider chung không có `login`; mọi provider có nút đăng nhập đều phải
      // kèm theo nó. Chặn ở đây để thêm provider mới không ném TypeScript-style
      // TypeError giữa chừng luồng.
      if (typeof provider.login !== 'function') {
        return { ok: false, reason: 'login-unsupported' };
      }
      sessionStorage.setItem(loginFlowKey, 'submitted');
      const result = provider.login({ username: settings.pttc1Username, password: settings.pttc1Password });
      loginSubmitted = Boolean(result.ok);
      if (!result.ok) sessionStorage.removeItem(loginFlowKey);
      logActivity(
        result.ok ? 'success' : 'error',
        result.ok ? 'Đã gửi biểu mẫu đăng nhập' : 'Đăng nhập tự động thất bại',
        result.reason || result.error || '',
      );
      if (result.ok && settings.autoResumeCourse) markAutoResumeAfterLogin();
      return result;
    } catch (error) {
      loginSubmitted = false;
      sessionStorage.removeItem(loginFlowKey);
      throw error;
    } finally {
      loginInProgress = false;
    }
  }

  async function continueLoginFlow() {
    if (!enabled) return;
    const phase = sessionStorage.getItem(loginFlowKey);
    if (provider.isLoginPage?.(location) ||
      (location.pathname === '/login/logout.php' && phase)) {
      const settings = await settingsStore.get();
      if (phase === 'login' || (settings.pttc1AutoLogin && phase !== 'submitted'))
        await loginWithSavedCredentials();
      return;
    }
    if (phase === 'login' && !loginRedirected && await allowedHere()) {
      if (!enabled) return;
      loginRedirected = true;
      location.assign('/login/index.php');
    } else if (phase === 'submitted' && provider.getAccount?.().authenticated) {
      sessionStorage.removeItem(loginFlowKey);
    }
  }

  async function tryResumeCourse(startIfIdle = false) {
    if (!enabled) return;
    if (provider.isLoginPage?.(location) || location.pathname === '/login/logout.php' ||
      sessionStorage.getItem(loginFlowKey) === 'login') return;
    const settings = await settingsStore.get();
    if (enabled && settings.autoResumeCourse && await allowedHere())
      resumeLowestProgressCourse({ startIfIdle });
  }

  function mountActivityHelpers() {
    const initiallyCompleted = wasQuizOrForumInitiallyCompleted();
    // Moodle có thể đánh dấu Forum là đã xem dù chưa đăng bài. Chỉ giữ nó lại để
    // xử lý thủ công trong trường hợp không còn Next nhưng snapshot course cho biết
    // đây chưa phải activity cuối; các trường hợp snapshot khác vẫn được bỏ qua.
    const blockedForumBeforeCourseEnd = initiallyCompleted &&
      location.pathname.startsWith('/mod/forum/') && forumRequiresTask() &&
      !usableNextButton(provider) && !isCurrentActivityLastInCourseSnapshot();
    if (initiallyCompleted && !blockedForumBeforeCourseEnd) {
      if (skippedInitiallyCompletedUrl === location.href) return;
      skippedInitiallyCompletedUrl = location.href;
      logActivity('info', 'Quiz/forum đã hoàn thành từ đầu course, bỏ qua theo snapshot', location.pathname);
      const state = activityState;
      waitClickDelay().then(async () => {
        if (!enabled || skippedInitiallyCompletedUrl !== location.href) return;
        if (!(await allowedHere()) || !(await markManualCompletion(state))) {
          skippedInitiallyCompletedUrl = undefined;
          return;
        }
        const button = usableNextButton(provider);
        if (!button) {
          if (!isCurrentActivityLastInCourseSnapshot()) {
            logActivity(
              'warn',
              'Không có Next nhưng activity chưa được xác nhận là bài cuối',
              location.pathname,
            );
            return;
          }
          // Quiz/forum này đã hoàn tất trước khi bắt đầu course. Nếu nó cũng là activity
          // cuối, không có Next là tín hiệu kết thúc khóa chứ không phải lỗi điều hướng.
          settingsStore.get().then(settings => {
            if (!enabled || skippedInitiallyCompletedUrl !== location.href) return;
            const started = finishCourseAndResume({ resume: settings.autoResumeCourse });
            activityState.courseFinished = started;
            activityState.returningToCourses = started && settings.autoResumeCourse;
            logActivity(
              'success',
              'Quiz/forum đã hoàn thành là hoạt động cuối — kết thúc khóa',
              settings.autoResumeCourse ? 'Đang quay về danh sách khóa học' : 'Đã kết thúc khóa',
            );
          });
          return;
        }
        button.click();
        logActivity('success', 'Đã bỏ qua quiz/forum đã hoàn thành', location.pathname);
      });
      return;
    }
    logActivity('info', 'Gắn trợ giúp Forum/Quiz cho trang', location.pathname);
    Promise.resolve(mountForumHelper()).catch(error =>
      recordLessonFailure(error.message || String(error), {stage: 'forum'}),
    );
    if (!quizMounted) {
      quizMounted = true;
      quizCleanup = mountQuizExtractor(provider);
    }
  }

  function dashboardCourseCardCount() {
    return document.querySelectorAll(
      '.card.dashboard-card, .coursebox, [data-region="course-content"] .card, .course-card, .courses-view-course-item, li.course',
    ).length;
  }

  function observePage() {
    observer?.disconnect();
    observeNextActivityClicks();
    observer = new MutationObserver(() => {
      if (!enabled) return;
      watchCurrentVideo();
      checkActivityCompletion();
      tryResumeCourse();
      const cardCount = location.pathname.startsWith('/my/') ? dashboardCourseCardCount() : 0;
      // RemUI thay toàn bộ danh sách card sau khi người dùng chọn "Tất cả".
      // Đồng bộ lại panel khi số card thay đổi; cờ cũ chỉ đồng bộ lần đầu nên
      // panel bị kẹt ở 12 course dù DOM đã có đủ course.
      if (cardCount && (!coursePanelSynced || cardCount !== coursePanelCardCount)) {
        clearTimeout(coursePanelTimer);
        coursePanelTimer = setTimeout(async () => {
          const settings = await settingsStore.get();
          coursePanelSynced = true;
          coursePanelCardCount = dashboardCourseCardCount();
          syncCourseStatusPanel(settings.showCourseStatus);
        }, 350);
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    watchCurrentVideo();
    checkActivityCompletion();
    clearInterval(completionTimer);
    completionTimer = setInterval(() => {
      watchCurrentVideo();
      checkActivityCompletion();
      tryResumeCourse();
    }, 1_000);
  }

  // Công tắc dừng chung: tắt là huỷ mọi lịch, ngắt observer và ẩn panel.
  function setEnabled(value) {
    if (value === enabled) return;
    enabled = value;
    clearTimeout(nextLessonTimer);
    clearTimeout(advancedGuardTimer);
    clearInterval(completionTimer);
    clearTimeout(coursePanelTimer);
    nextLessonTimer = undefined;
    nextLessonSource = undefined;
    coursePanelSynced = false;
    coursePanelCardCount = -1;

    if (!enabled) {
      activityState.returningToCourses = false;
      observer?.disconnect();
      removeNextClickListener?.();
      removeNextClickListener = undefined;
      quizCleanup?.();
      quizCleanup = undefined;
      quizMounted = false;
      stopAutoResume();
      sessionStorage.removeItem(loginFlowKey);
      finishLearningSession();
      syncCourseStatusPanel(false);
      return;
    }
    startLearningLog();
    observePage();
    mountActivityHelpers();
    continueLoginFlow();
    tryResumeCourse(true);
    settingsStore.get().then(settings => syncCourseStatusPanel(settings.showCourseStatus));
  }

  // Chưa chạy gì cho tới khi biết công tắc đang bật hay tắt.
  settingsStore.get().then(async (settings) => {
    enabled = settings.extensionEnabled !== false;
    if (!enabled) {
      syncCourseStatusPanel(false);
      return;
    }
    observePage();
    await continueLoginFlow();
    if (provider.isLoginPage?.(location) || sessionStorage.getItem(loginFlowKey) === 'login') return;
    if (!enabled) return;
    startLearningLog();
    if (finishOnTerminalNavigationDestination()) return;
    mountActivityHelpers();
    tryResumeCourse(true);
    syncCourseStatusPanel(settings.showCourseStatus);
  });

  return {
    async handleMessage(message) {
      if (message?.type === MESSAGE.COURSE_STATUS) {
        const settings = await settingsStore.get();
        return { supported: true, provider: provider.id, enabled,
          courseFinished: Boolean(activityState.courseFinished),
          returningToCourses: Boolean(activityState.returningToCourses),
          autoNextLesson: settings.autoNextLesson, autoResumeCourse: settings.autoResumeCourse };
      }
      if (message?.type === MESSAGE.ACCOUNT_STATUS) {
        return provider.getAccount?.() ?? { authenticated: false };
      }
      if (message?.type === MESSAGE.NEXT_LESSON) return nextLesson();
      if (message?.type === MESSAGE.LOGIN_WITH_SAVED_CREDENTIALS)
        return enabled
          ? loginWithSavedCredentials()
          : { ok: false, reason: 'extension-disabled' };
      if (message?.type === MESSAGE.REFRESH_COURSE_PANEL) {
        if (!enabled) return { ok: true, enabled: false };
        const settings = await settingsStore.get();
        syncCourseStatusPanel(settings.showCourseStatus);
        return { ok: true };
      }
      if (message?.type === MESSAGE.START_AUTO_RESUME) {
        return enabled ? startAutoResume() : { ok: false, reason: 'extension-disabled' };
      }
      return undefined;
    },
    setEnabled,
    async refreshSettings() {
      await watchCurrentVideo();
    },
    async refreshForumHelper() {
      if (enabled) await mountForumHelper();
    },
    destroy() {
      enabled = false;
      logActivity('warn', 'Dừng controller (trang được nạp lại)');
      observer?.disconnect();
      removeNextClickListener?.();
      removeNextClickListener = undefined;
      quizCleanup?.();
      clearTimeout(coursePanelTimer);
      clearTimeout(nextLessonTimer);
      clearInterval(completionTimer);
      stopAutoResume();
    },
  };
}
