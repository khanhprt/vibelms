export const MESSAGE = Object.freeze({
  COURSE_STATUS: 'COURSE_STATUS',
  NEXT_LESSON: 'NEXT_LESSON',
  GENERATE_DISCUSSION: 'GENERATE_DISCUSSION',
  GENERATE_FORUM_REPLY: 'GENERATE_FORUM_REPLY',
  SUGGEST_QUIZ_ANSWER: 'SUGGEST_QUIZ_ANSWER',
  ACCOUNT_STATUS: 'ACCOUNT_STATUS',
  LOGIN_WITH_SAVED_CREDENTIALS: 'LOGIN_WITH_SAVED_CREDENTIALS',
  REFRESH_COURSE_PANEL: 'REFRESH_COURSE_PANEL',
  START_AUTO_RESUME: 'START_AUTO_RESUME',
  FETCH_QUIZ_IMAGE: 'FETCH_QUIZ_IMAGE',
  DEBUG_LOG_APPEND: 'DEBUG_LOG_APPEND',
});

// Bộ đệm câu hỏi nằm trong storage.local (theo extension, không theo tab) để sống sót qua
// các lần chuyển trang của Moodle. Popup/options đọc và xuất từ khoá này.
export const QUIZ_DUMP_KEY = 'vernalQuizDump';

export const DEFAULT_SETTINGS = Object.freeze({
  assistEnabled: false,
  extensionEnabled: true,
  allowedDomains: [],
  llmEndpoint: 'https://api.vilao.ai/v1/chat/completions',
  llmApiKey: '',
  llmModel: 'gpt-4o',
  // Model dự phòng chỉ dùng cho câu quiz có ảnh; model chính vẫn xử lý mọi request khác.
  quizVisionModel: 'gemini-3.8-flash',
  pttc1Username: '',
  pttc1Password: '',
  pttc1AutoLogin: false,
  showCourseStatus: false,
  // Panel nhật ký hoạt động hiện trên mọi trang để luôn biết extension còn chạy hay đã dừng.
  showActivityLog: true,
  autoResumeCourse: true,
  autoNextLesson: true,
  forumHelperEnabled: true,
  nextLessonDelaySeconds: 5,
  documentViewSeconds: 30,
  clickDelaySeconds: 1,
  autoPlayVideo: false,
  autoStartQuiz: true,
  quizExportEnabled: false,
});
