import { finishLearningSession } from '../shared/run-log.js';
import { logActivity } from './activity-log.js';

const FLOW_KEY = 'vernal:auto-resume-phase';
const COURSES_PATH = '/my/courses.php';
const COURSE_CHECK_KEY = 'vernal:auto-resume-course-check';
const CURRENT_COURSE_KEY = 'vernal:current-course-id';
const LAST_ACTIVITY_KEY_PREFIX = 'vernal:last-activity:';
const QUIZ_FORUM_SNAPSHOT_KEY = 'vernal:quiz-forum-completion-snapshot';
let navigationTimer;
let navigationTarget;
let lastCourseScanSignature;
const navigateAfterDelay = (url) => {
  if (navigationTarget === url) return;
  clearTimeout(navigationTimer);
  navigationTarget = url;
  navigationTimer = setTimeout(() => {
    navigationTimer = undefined;
    navigationTarget = undefined;
    logActivity('info', 'Đang chuyển trang', String(url).replace(location.origin, ''));
    location.assign(url);
  }, 500);
};

export function stopAutoResume() {
  clearTimeout(navigationTimer);
  navigationTimer = undefined;
  navigationTarget = undefined;
  sessionStorage.removeItem(FLOW_KEY);
  sessionStorage.removeItem(COURSE_CHECK_KEY);
}

function courseCards() {
  return [
    ...document.querySelectorAll(
      '.card.dashboard-card, .coursebox, [data-region="course-content"] .card, .course-card, .courses-view-course-item, li.course',
    ),
  ];
}

function getProgress(card) {
  const progress = card.querySelector(
    '[aria-valuenow], [role="progressbar"], [data-progress], [data-percentage], progress, .progress-bar, .progress',
  );
  const raw = progress?.getAttribute('aria-valuenow') || progress?.getAttribute('data-progress') ||
    progress?.getAttribute('data-percentage') || progress?.style.width || '';
  const progressText = card.querySelector(
    '.progress-text, [data-region="progress-text"], [data-region="progress"], .progress, .text-muted',
  )?.textContent?.trim();
  const text = progressText || progress?.getAttribute('aria-label') || card.textContent || '';
  const match = text.match(/(\d+)\s*(?:trên|trong|of|\/)\s*(\d+)/i);
  const percent = Number.parseFloat(raw);
  if (Number.isFinite(percent)) return percent;
  if (match && Number(match[2]) > 0) return (Number(match[1]) / Number(match[2])) * 100;
  const percentText = text.match(/(\d+(?:\.\d+)?)\s*%/);
  return percentText ? Number(percentText[1]) : null;
}

function looksCompleted(card, progress) {
  if (Number.isFinite(progress) && progress >= 100) return true;
  const text = String(card.textContent || '').replace(/\s+/g, ' ').trim();
  // "0 trong 25 hoạt động đã hoàn thành" mô tả tiến độ 0%, không phải trạng
  // thái completed. Chỉ loại khi Moodle biểu thị hoàn tất toàn bộ một cách rõ ràng.
  return /(?:^|\s)100\s*%|\bcompleted\b|hoàn thành khóa học|tất cả hoạt động.*đã hoàn thành/i.test(text);
}

// Trang "Các môn học của tôi" của theme RemUI mặc định chỉ đưa 12 khóa vào DOM.
// Đổi về "Tất cả" trước khi tính tiến độ, nếu control này có mặt.
function requestAllCourses() {
  const selects = [...document.querySelectorAll('select')];
  const select = selects.find((item) => {
    const options = [...(item.options || [])];
    return options.some(option => /^(all|tất cả)$/i.test(String(option.textContent || '').trim())) &&
      options.some(option => /^\d+$/.test(String(option.textContent || '').trim()));
  });
  if (!select || select.dataset?.vernalAllCoursesRequested === 'true') return false;
  const allOption = [...select.options].find(option => /^(all|tất cả)$/i.test(String(option.textContent || '').trim()));
  if (!allOption || select.value === allOption.value) return false;
  if (select.dataset) select.dataset.vernalAllCoursesRequested = 'true';
  select.value = allOption.value;
  select.dispatchEvent(new Event('input', { bubbles: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
  logActivity('info', 'Đang hiển thị tất cả khóa học trước khi chọn tiến độ thấp nhất');
  return true;
}

export function markAutoResumeAfterLogin() {
  sessionStorage.removeItem(COURSE_CHECK_KEY);
  sessionStorage.setItem(FLOW_KEY, 'courses');
}

// Đánh dấu khóa vừa học xong để không chọn lại nó ở vòng sau. Cần course id
// chính xác, ngoài ra đọc thêm từ class "course-<id>" mà Moodle luôn gắn lên <body>
// khi ở trong một khóa — breadcrumb có thể vắng ở một số theme.
function completedCourseId() {
  const link = document.querySelector(
    '.breadcrumb a[href*="/course/view.php"], [aria-label="breadcrumb"] a[href*="/course/view.php"], #page-navbar a[href*="/course/view.php"]',
  );
  if (link?.href) {
    const url = new URL(link.href, location.href);
    const courseId = url.origin === location.origin ? url.searchParams.get('id') : null;
    if (courseId) return courseId;
  }
  return document.body?.className?.match(/(?:^|\s)course-(\d+)(?:\s|$)/)?.[1] ||
    sessionStorage.getItem(CURRENT_COURSE_KEY) || null;
}

function isResumeableActivityUrl(url) {
  return url.origin === location.origin &&
    /^\/mod\/[^/]+\/(?:view|attempt|discuss)\.php$/.test(url.pathname);
}

// localStorage sống sót khi đóng tab/trình duyệt, khác với sessionStorage dùng cho flow
// tạm thời. Chỉ lưu URL activity Moodle, không lưu nội dung học hay thông tin đăng nhập.
export function rememberCurrentActivity() {
  try {
    const url = new URL(location.href);
    if (!isResumeableActivityUrl(url)) return false;
    const courseId = completedCourseId();
    if (!courseId || !globalThis.localStorage) return false;
    globalThis.localStorage.setItem(
      `${LAST_ACTIVITY_KEY_PREFIX}${courseId}`,
      JSON.stringify({ url: url.href, savedAt: Date.now() }),
    );
    logActivity('info', 'Đã lưu vị trí học tiếp', url.pathname);
    return true;
  } catch (error) {
    console.warn('Không thể lưu vị trí học tiếp:', error);
    return false;
  }
}

export function finishCourseAndResume({ resume = true } = {}) {
  const courseId = completedCourseId();
  if (courseId) {
    sessionStorage.setItem(`vernal_completed_course_${courseId}`, 'true');
    globalThis.localStorage?.removeItem(`${LAST_ACTIVITY_KEY_PREFIX}${courseId}`);
  }
  if (!resume) {
    stopAutoResume();
    return true;
  }
  sessionStorage.removeItem(COURSE_CHECK_KEY);
  sessionStorage.setItem(FLOW_KEY, 'return-courses');
  navigateAfterDelay(COURSES_PATH);
  return true;
}

function isUsableActivityLink(link) {
  if (!link?.href || link.getAttribute?.('aria-disabled') === 'true') return false;
  const url = new URL(link.href, location.href);
  return url.origin === location.origin && /^\/mod\/[^/]+\/(?:view|attempt|discuss)\.php$/.test(url.pathname);
}

function courseActivities() {
  const activities = [...document.querySelectorAll('li.activity, [data-for="cmitem"], .activity')];
  const links = [];
  for (const activity of activities) {
    const link = activity.querySelector('a[href*="/mod/"]');
    if (!isUsableActivityLink(link)) continue;
    links.push(link);
  }
  if (links.length) return links;
  // Themes can expose a plain list of links instead of Moodle activity wrappers.
  return [...document.querySelectorAll(
    '.activityinstance a[href*="/mod/"], .course-content a[href*="/mod/"], #region-main a[href*="/mod/"]',
  )].filter(isUsableActivityLink);
}

function isDownloadResource(link) {
  try {
    return new URL(link.href, location.href).pathname.startsWith('/mod/resource/');
  } catch {
    return false;
  }
}

function snapshotQuizAndForumCompletion(courseId) {
  const incompleteIds = [];
  const incompleteActivities = [];
  let foundCompletionData = false;
  let lastActivityId = null;
  for (const item of document.querySelectorAll('[data-for="cm"]')) {
    if (typeof item.querySelector !== 'function') continue;
    const completion = item.querySelector('[data-for="cm_completion"]');
    const link = item.querySelector('a[data-for="cm_name"][href*="/mod/"]');
    if (!isUsableActivityLink(link)) continue;
    const activityUrl = new URL(link.href, location.href);
    const activityId = activityUrl.searchParams.get('id');
    if (activityId) lastActivityId = activityId;
    if (!completion) continue;
    const module = activityUrl.pathname.match(/^\/mod\/([^/]+)\//)?.[1];
    if (module !== 'quiz' && module !== 'forum') continue;
    foundCompletionData = true;
    if (completion.getAttribute('data-value') === '0') {
      const cmid = activityId;
      if (!cmid) continue;
      incompleteIds.push(cmid);
      incompleteActivities.push({
        cmid,
        module,
        name: link.textContent?.replace(/\s+/g, ' ').trim() || 'Không rõ tên activity',
      });
    }
  }
  const snapshot = {
    courseId,
    foundCompletionData,
    incompleteIds: incompleteIds.filter(Boolean),
    lastActivityId,
  };
  sessionStorage.setItem(QUIZ_FORUM_SNAPSHOT_KEY, JSON.stringify(snapshot));
  logActivity(
    'info',
    `Đã chụp trạng thái Moodle: ${snapshot.incompleteIds.length} quiz/forum chưa hoàn thành`,
  );
  for (const activity of incompleteActivities)
    logActivity('info', 'Quiz/forum chưa hoàn thành lúc bắt đầu course',
      `cmid ${activity.cmid} · ${activity.module} · ${activity.name}`);
  return snapshot;
}

// Chỉ bỏ qua quiz/forum vốn đã hoàn thành lúc bắt đầu course. Activity không có
// completion data luôn được học theo thứ tự để tránh bỏ sót.
export function wasQuizOrForumInitiallyCompleted() {
  try {
    const url = new URL(location.href);
    const module = url.pathname.match(/^\/mod\/([^/]+)\//)?.[1];
    const cmid = url.searchParams.get('id');
    const snapshot = JSON.parse(sessionStorage.getItem(QUIZ_FORUM_SNAPSHOT_KEY) || 'null');
    const courseId = completedCourseId();
    return (module === 'quiz' || module === 'forum') && Boolean(cmid) &&
      snapshot?.foundCompletionData && snapshot.courseId === courseId &&
      !snapshot.incompleteIds.includes(cmid);
  } catch {
    return false;
  }
}

// Chỉ coi việc thiếu nút Next là kết thúc course nếu snapshot danh sách activity
// xác nhận activity hiện tại đứng cuối. Điều này tránh đánh dấu hoàn thành nhầm
// khi Moodle/theme không hiện thanh điều hướng.
export function isCurrentActivityLastInCourseSnapshot() {
  try {
    const url = new URL(location.href);
    // discuss.php chỉ có discussion id (d), không có course-module id (id).
    // Breadcrumb của Moodle vẫn trỏ về forum/view.php?id=<cmid>, dùng nó để
    // đối chiếu chính xác với activity cuối trong snapshot course.
    const forumView = document.querySelector(
      '.breadcrumb a[href*="/mod/forum/view.php?id="], [aria-label="breadcrumb"] a[href*="/mod/forum/view.php?id="], #page-navbar a[href*="/mod/forum/view.php?id="]',
    );
    const activityId = url.searchParams.get('id') || url.searchParams.get('cmid') ||
      (forumView?.href ? new URL(forumView.href, location.href).searchParams.get('id') : null);
    const snapshot = JSON.parse(sessionStorage.getItem(QUIZ_FORUM_SNAPSHOT_KEY) || 'null');
    return Boolean(activityId && snapshot?.courseId === completedCourseId() &&
      snapshot.lastActivityId === activityId);
  } catch {
    return false;
  }
}

export function hasCurrentCourseActivitySnapshot() {
  try {
    const snapshot = JSON.parse(sessionStorage.getItem(QUIZ_FORUM_SNAPSHOT_KEY) || 'null');
    return Boolean(snapshot?.courseId === completedCourseId() && snapshot.lastActivityId);
  } catch {
    return false;
  }
}

export function resumeLowestProgressCourse({ startIfIdle = false } = {}) {
  if (location.pathname === '/course/view.php') {
    const courseId = new URL(location.href).searchParams.get('id');
    if (courseId) sessionStorage.setItem(CURRENT_COURSE_KEY, courseId);
  }
  let phase = sessionStorage.getItem(FLOW_KEY);
  if (startIfIdle && location.pathname === '/course/view.php' && (!phase || phase === 'courses')) {
    phase = 'activity';
    sessionStorage.setItem(FLOW_KEY, phase);
  }
  if (startIfIdle && location.pathname === COURSES_PATH &&
    (!phase || phase === 'activity' || phase === 'video')) {
    markAutoResumeAfterLogin();
    phase = 'courses';
  }
  if (phase === 'verify-course') phase = 'return-courses';
  if (location.pathname.startsWith('/mod/') && phase !== 'return-courses') {
    stopAutoResume();
    return false;
  }
  if (!phase) return false;

  if (phase === 'return-courses') {
    if (location.pathname !== COURSES_PATH) {
      navigateAfterDelay(COURSES_PATH);
      return true;
    }
    sessionStorage.removeItem(COURSE_CHECK_KEY);
    sessionStorage.setItem(FLOW_KEY, 'courses');
    phase = 'courses';
  }

  if (phase === 'courses') {
    if (location.pathname !== COURSES_PATH) {
      navigateAfterDelay(COURSES_PATH);
      return true;
    }
    if (requestAllCourses()) return true;
    const cards = courseCards();
    const available = cards
      .map((card) => ({
        card,
        link: card.querySelector('a[href*="/course/view.php"], .coursename a, a.coursename'),
        progress: getProgress(card),
      }))
      .map((item) => ({ ...item, completedHint: looksCompleted(item.card, item.progress) }))
      .filter(({ link, completedHint }) => {
        if (!link?.href) return false;
        const url = new URL(link.href, location.href);
        if (url.origin !== location.origin || url.pathname !== '/course/view.php') return false;
        const courseId = url.searchParams.get('id');
        if (!courseId) return false;
        return !completedHint && sessionStorage.getItem(`vernal_completed_course_${courseId}`) !== 'true';
      });
    const scanDetail = cards.map((card) => {
      const link = card.querySelector('a[href*="/course/view.php"], .coursename a, a.coursename');
      const id = link?.href ? new URL(link.href, location.href).searchParams.get('id') || '?' : 'no-link';
      const progress = getProgress(card);
      return `${id}:${progress ?? '?'}${looksCompleted(card, progress) ? ':completed' : ''}`;
    }).join(', ');
    const scanSignature = `${cards.length}|${scanDetail}`;
    if (scanSignature !== lastCourseScanSignature) {
      lastCourseScanSignature = scanSignature;
      logActivity(
        'info',
        'Quét danh sách khóa học để chọn tiếp tục',
        `Tổng card: ${cards.length}; còn khả dụng: ${available.length}; chi tiết id:%: ${scanDetail || 'không có card'}`,
      );
    }
    const measuredCourses = available.filter(({ progress }) => progress !== null && progress < 100);
    const unknownProgressCourses = available.filter(({ progress }) => progress === null);
    // Một số card RemUI không xuất phần trăm/tiến độ cho người học. Đừng chờ vô
    // hạn trong trường hợp đó: chọn course chưa bị đánh dấu hoàn tất theo thứ tự
    // dashboard, đồng thời ghi rõ rằng LMS không cung cấp % để so sánh.
    const courses = measuredCourses.length ? measuredCourses : unknownProgressCourses;
    if (!courses.length) {
      const stillLoading = cards.some((card) =>
        !card.querySelector('a[href*="/course/view.php"], .coursename a, a.coursename')?.href,
      ) || available.some(({ progress }) => progress === null);
      if (cards.length && !stillLoading) {
        logActivity('success', 'Đã hoàn thành mọi khóa có tiến độ dở');
        finishLearningSession();
        stopAutoResume();
      }
      return false;
    }
    courses.sort((left, right) => (left.progress ?? Number.POSITIVE_INFINITY) -
      (right.progress ?? Number.POSITIVE_INFINITY));
    sessionStorage.setItem(CURRENT_COURSE_KEY, new URL(courses[0].link.href, location.href).searchParams.get('id'));
    sessionStorage.setItem(FLOW_KEY, 'activity');
    logActivity(
      measuredCourses.length ? 'info' : 'warn',
      measuredCourses.length
        ? 'Chọn khóa có tiến độ thấp nhất để tiếp tục'
        : 'LMS không hiển thị % tiến độ — chọn khóa đầu tiên chưa hoàn tất',
      `course ${new URL(courses[0].link.href, location.href).searchParams.get('id') || '?'} · ${courses[0].progress ?? 'không rõ'}%`,
    );
    navigateAfterDelay(courses[0].link.href);
    return true;
  }

  if ((phase === 'activity' || phase === 'video') && location.pathname === '/course/view.php') {
    const courseId = new URL(location.href).searchParams.get('id');
    const snapshot = courseId ? snapshotQuizAndForumCompletion(courseId) : null;
    const activities = courseActivities();
    // Resource dạng file có thể mở hộp tải xuống native của Chrome, nơi content
    // script không thể đóng. Chỉ đi vào activity có thể học được; nếu resource là
    // activity cuối cùng trong snapshot thì kết thúc course luôn.
    const activity = activities.find(link => !isDownloadResource(link));
    if (activity?.href) {
      stopAutoResume();
      logActivity('info', 'Bắt đầu course theo thứ tự activity', new URL(activity.href).pathname);
      navigateAfterDelay(activity.href);
      return true;
    }
    const finalResource = activities.find(link =>
      isDownloadResource(link) && new URL(link.href, location.href).searchParams.get('id') === snapshot?.lastActivityId,
    );
    if (finalResource) {
      logActivity('info', 'Bỏ qua resource tải file ở cuối course', new URL(finalResource.href, location.href).pathname);
      finishCourseAndResume({ resume: true });
      return true;
    }
  }
  return false;
}
