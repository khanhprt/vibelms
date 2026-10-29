const PANEL_ID = 'vernal-course-status';

function escapeHtml(value) {
  return value.replace(
    /[&<>'"]/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;',
      })[char],
  );
}

function extractCourses() {
  const cards = document.querySelectorAll(
    '.card.dashboard-card, .coursebox, [data-region="course-content"] .card, .course-card, .courses-view-course-item, li.course',
  );
  // Không giới hạn 12: theme RemUI có thể chỉ hiện 12 card ban đầu, nhưng sau khi
  // người dùng chọn "Tất cả" toàn bộ card được thêm vào DOM. Panel phải phản ánh
  // đúng tập card hiện có, thay vì giữ lại giới hạn của lượt render đầu tiên.
  return [...cards].map((card, index) => {
    const courseLink = card.querySelector(
      'a[href*="/course/view.php?id="], .coursename a, a.coursename',
    );
    const title =
      courseLink?.textContent?.trim() ||
      card.querySelector('.coursename, .card-title, h3, h4')?.textContent?.trim() ||
      `Khóa học ${index + 1}`;
    const progress = card.querySelector(
      '[aria-valuenow], [role="progressbar"], [data-progress], [data-percentage], progress, .progress-bar, .progress',
    );
    const raw = progress?.getAttribute('aria-valuenow') || progress?.getAttribute('data-progress') ||
      progress?.getAttribute('data-percentage') || progress?.style.width || '';
    const progressText = card.querySelector(
      '.progress-text, [data-region="progress-text"], [data-region="progress"], .progress, .text-muted',
    )?.textContent?.trim();
    const completionText = progressText || progress?.getAttribute('aria-label') || card.textContent || '';
    const completion = completionText.match(/(\d+)\s*(?:trên|trong|of|\/)\s*(\d+)/i);
    // Mẫu số bằng 0 sẽ ra Infinity và thiếu số sẽ ra NaN — giá trị đó đi thẳng
    // vào thuộc tính `style` và phá thanh tiến độ. Không có mẫu số hợp lệ thì
    // coi như LMS chưa công bố tiến độ.
    const total = completion ? Number(completion[2]) : 0;
    const calculated =
      completion && total > 0
        ? Math.round((Number(completion[1]) / total) * 100)
        : null;
    const parsed = Number.parseFloat(raw);
    // percent đi thẳng vào innerHTML nên chỉ nhận số hữu hạn trong khoảng
    // 0-100, hoặc null để vẽ dấu "—" bên dưới.
    const percent = Number.isFinite(parsed) ? parsed : calculated;

    return {
      title,
      url: courseLink?.href || '',
      percent: Number.isFinite(percent)
        ? Math.min(100, Math.max(0, percent))
        : null,
      completionText: completionText.trim(),
    };
  });
}
export function syncCourseStatusPanel(enabled) {
  document.querySelector(`#${PANEL_ID}`)?.remove();
  if (!enabled || !location.pathname.startsWith('/my/')) return;
  const courses = extractCourses();
  const host = document.createElement('aside');
  host.id = PANEL_ID;
  host.innerHTML = `<style>#${PANEL_ID}{position:fixed;z-index:2147483647;right:24px;bottom:24px;width:320px;color:#ecfff5;font:14px system-ui,sans-serif}#${PANEL_ID} .card{overflow:hidden;border:1px solid #b2ffda42;border-radius:0;background:linear-gradient(160deg,#182448 0%,#10152f 56%,#0b1025 100%);box-shadow:0 12px 30px #00000061,inset 0 1px #ffffff14}#${PANEL_ID} header{display:flex;align-items:center;justify-content:space-between;padding:16px 17px 12px;background:linear-gradient(90deg,#1b805d33,transparent)}#${PANEL_ID} h2{margin:0;font-size:15px}#${PANEL_ID} small{color:#98b6ad}#${PANEL_ID} button{border:0;background:transparent;color:#8bf0bc;font-size:19px;cursor:pointer}#${PANEL_ID} .list{max-height:270px;overflow:auto;padding:0 17px 12px;scrollbar-width:thin;scrollbar-color:#7cf5df73 #081023a6}#${PANEL_ID} .list::-webkit-scrollbar{width:8px;height:8px}#${PANEL_ID} .list::-webkit-scrollbar-track{background:#081023a6}#${PANEL_ID} .list::-webkit-scrollbar-thumb{background:#7cf5df73}#${PANEL_ID} .list::-webkit-scrollbar-thumb:hover{background:#7cf5dfb3}#${PANEL_ID} .list::-webkit-scrollbar-corner{background:#081023a6}#${PANEL_ID} .course{display:block;padding:11px 0;border-top:1px solid #ffffff12;color:inherit;text-decoration:none;cursor:pointer}#${PANEL_ID} .course:hover{background:#6be6ad0d}#${PANEL_ID} .line{display:flex;justify-content:space-between;gap:12px;font-size:12px;font-weight:650}#${PANEL_ID} .line span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#${PANEL_ID} .pct{color:#83edb7}#${PANEL_ID} .meta{margin-top:4px;font-size:10px;color:#99b7ae}#${PANEL_ID} .track{height:5px;margin-top:8px;border-radius:0;background:#ffffff18;overflow:hidden}#${PANEL_ID} .bar{height:100%;border-radius:0;background:linear-gradient(90deg,#45bf8a,#a2ffd1);box-shadow:0 0 10px #66e6a9}</style><div class="card"><header><div><h2>Tiến độ khóa học</h2><small>${courses.length} khóa học đang hiển thị</small></div><button aria-label="Đóng">×</button></header><div class="list">${courses.length ? courses.map((course) => `<a class="course" href="${escapeHtml(course.url)}"><div class="line"><span>${escapeHtml(course.title)}</span><span class="pct">${course.percent}%</span></div><div class="meta">${escapeHtml(course.completionText || 'Bấm để vào học tiếp')}</div><div class="track"><div class="bar" style="width:${course.percent}%"></div></div></a>`).join('') : '<small>Không tìm thấy khóa học hoặc tiến độ trên trang này.</small>'}</div></div>`;
  [...host.querySelectorAll('.course')].forEach((item, index) => {
    if (courses[index]?.percent !== null) return;
    item.querySelector('.pct').textContent = '—';
    item.querySelector('.track')?.remove();
    const meta = item.querySelector('.meta');
    if (meta && !courses[index].completionText) meta.textContent = 'LMS chưa công bố tiến độ cho khóa này';
  });
  host.querySelector('button').addEventListener('click', () => host.remove());
  document.body.append(host);
}
